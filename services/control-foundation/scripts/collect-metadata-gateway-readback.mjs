import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { metadataGatewayCapturePlan, metadataPackageProjection, validateMetadataPackagePin,
  verifyMetadataGatewayReadback, verifyMetadataPackageObservation } from './verify-metadata-gateway-readback.mjs';

const { account, region, functionArn, maxBytes, stageName } = metadataGatewayCapturePlan;
const apiId = '0yer5gvdw3';
const profilePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}(?![\s\S])/;
const roleIdPattern = /^AROA[A-Z0-9]{17}(?![\s\S])/;
const decoder = new TextDecoder('utf-8', { fatal: true });
const parse = bytes => JSON.parse(decoder.decode(bytes));

export function collectMetadataGatewayReadback(approvedApiId, roleId, invoke, approvedPackageSha256) {
  if (approvedApiId !== apiId || typeof roleId !== 'string' || !roleIdPattern.test(roleId)) {
    throw new Error('Expected the reviewed API ID and independently approved IAM role ID.');
  }
  const withPackage = approvedPackageSha256 !== undefined;
  if (withPackage) validateMetadataPackagePin(approvedPackageSha256);
  const call = (...args) => parse(invoke(args));
  const caller = () => {
    const result = call('sts', 'get-caller-identity');
    const prefix = `arn:aws:sts::${account}:assumed-role/`;
    const role = typeof result?.Arn === 'string' && result.Arn.startsWith(prefix)
      ? /^([\w+=,.@-]+)\/([\w+=,.@-]+)(?![\s\S])/.exec(result.Arn.slice(prefix.length)) : null;
    if (result?.Account !== account || !role || result.UserId !== `${roleId}:${role[2]}`) {
      throw new Error('The AWS session does not match the reviewed account and IAM role ID.');
    }
    return { Account: result.Account, Arn: result.Arn, UserId: result.UserId };
  };
  const identity = caller();
  const observePackage = () => {
    const observed = call('lambda', 'get-function-configuration', '--function-name', functionArn, '--query', metadataPackageProjection);
    verifyMetadataPackageObservation(observed, approvedPackageSha256);
    return observed;
  };
  const packageBefore = withPackage ? observePackage() : undefined;

  const gatewayArgs = ['--api-id', apiId];
  const stages = () => call('apigatewayv2', 'get-stages', ...gatewayArgs, '--no-paginate');
  const stagesBefore = stages();
  const stage = Array.isArray(stagesBefore?.Items) && stagesBefore.Items.length === 1 ? stagesBefore.Items[0] : null;
  if (stagesBefore?.NextToken !== undefined || stage?.StageName !== stageName
    || typeof stage.DeploymentId !== 'string' || !/^[a-z0-9]{1,64}(?![\s\S])/.test(stage.DeploymentId)) {
    throw new Error('Expected a complete read of the reviewed default stage.');
  }
  const api = call('apigatewayv2', 'get-api', ...gatewayArgs);
  const deployment = call('apigatewayv2', 'get-deployment', ...gatewayArgs, '--deployment-id', stage.DeploymentId);
  const integrations = call('apigatewayv2', 'get-integrations', ...gatewayArgs, '--no-paginate');
  const routes = call('apigatewayv2', 'get-routes', ...gatewayArgs, '--no-paginate');
  const getPolicy = () => call('lambda', 'get-policy', '--function-name', functionArn);
  const lambdaPolicy = getPolicy();

  const scratch = mkdtempSync(join(tmpdir(), 'orio-metadata-gateway-'));
  let definition;
  try {
    const file = join(scratch, 'stage.json');
    invoke(['apigatewayv2', 'export-api', ...gatewayArgs, '--stage-name', stageName,
      '--output-type', 'JSON', '--specification', 'OAS30', '--include-extensions', file]);
    const status = lstatSync(file);
    if (!status.isFile() || status.size > maxBytes) throw new Error('Expected a bounded JSON stage export.');
    definition = parse(readFileSync(file));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (!isDeepStrictEqual(getPolicy(), lambdaPolicy)) throw new Error('The Lambda invocation policy changed during collection.');
  const stagesAfter = stages();
  const packageAfter = withPackage ? observePackage() : undefined;
  if (!isDeepStrictEqual(caller(), identity)) throw new Error('The AWS caller changed during collection.');
  const bytes = Buffer.from(JSON.stringify({
    CallerAccount: identity.Account, Api: api, Deployment: deployment, Integrations: integrations,
    Routes: routes, LambdaPolicy: lambdaPolicy, StagesBefore: stagesBefore, StagesAfter: stagesAfter,
    StageExport: { ApiId: apiId, StageName: stageName, Definition: definition },
    ...(withPackage ? { LambdaPackageBefore: packageBefore, LambdaPackageAfter: packageAfter } : {}),
  }) + '\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  verifyMetadataGatewayReadback(apiId, bytes, sha256, approvedPackageSha256);
  return { bytes, sha256 };
}

export function savePrivateCapture(output, bytes) {
  const folder = dirname(resolve(output));
  const status = lstatSync(folder);
  if (!status.isDirectory() || (process.platform !== 'win32' && (status.mode & 0o077) !== 0)) {
    throw new Error('Expected a private destination directory.');
  }
  const scratch = mkdtempSync(join(folder, '.orio-metadata-'));
  try {
    const temporary = join(scratch, 'capture.json');
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    linkSync(temporary, output);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function scopedMetadataAwsInvoker(profile) {
  if (!profilePattern.test(profile ?? '')) throw new Error('Expected an explicit AWS profile.');
  const env = { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    AWS_EC2_METADATA_DISABLED: 'true', AWS_CLI_AUTO_PROMPT: 'off', AWS_MAX_ATTEMPTS: '1' };
  return args => execFileSync('aws', [...args, '--profile', profile, '--region', region,
    '--output', 'json', '--no-cli-pager'], { env, timeout: 20_000, maxBuffer: maxBytes, stdio: ['ignore', 'pipe', 'pipe'] });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [profile, approvedApiId, roleId, output, approvedPackageSha256] = process.argv.slice(2);
    if ((process.argv.length !== 6 && process.argv.length !== 7) || !profilePattern.test(profile ?? '') || !output?.endsWith('.json')) {
      throw new Error('Expected an explicit AWS profile, approved API ID, IAM role ID and new private JSON file.');
    }
    const invoke = scopedMetadataAwsInvoker(profile);
    const { bytes, sha256 } = collectMetadataGatewayReadback(approvedApiId, roleId, invoke, approvedPackageSha256);
    savePrivateCapture(output, bytes);
    console.log(JSON.stringify({ captureSha256: sha256, independentReviewRequired: true, deploymentAuthorized: false }));
  } catch {
    console.error('Gateway capture refused. Verify the scoped AWS session, reviewed plan and new private output path.');
    process.exitCode = 1;
  }
}
