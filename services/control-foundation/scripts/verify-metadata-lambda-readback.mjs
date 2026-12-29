import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import template from '../../../infrastructure/aws/metadata-private-lambda.json' with { type: 'json' };

const account = '720232346199';
const region = 'us-east-1';
const fn = template.Resources.MetadataFunction.Properties;
const functionArn = `arn:aws:lambda:${region}:${account}:function:${fn.FunctionName}`;
const roleArn = `arn:aws:iam::${account}:role/${template.Resources.MetadataRole.Properties.RoleName}`;
const vpcId = template.Resources.ReaderSecurityGroup.Properties.VpcId;
const digest = /^[a-f0-9]{64}(?![\s\S])/;
const maxBytes = 64 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const emptyList = value => value === undefined || (Array.isArray(value) && value.length === 0);

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

export function verifyMetadataLambdaReadback(build, approvedPackageSha256, approvedReaderGroup, captureBytes, captureSha256) {
  requireMatch(typeof approvedPackageSha256 === 'string' && digest.test(approvedPackageSha256)
    && build?.kind === 'ORIO_METADATA_LAMBDA_BUILD' && build.sha256 === approvedPackageSha256
    && build.databaseAuthority === 'THREE_REGISTRY_TABLES_ONLY' && build.financialExecutionEnabled === false
    && build.runtime === fn.Runtime && build.handler === fn.Handler
    && Number.isSafeInteger(build.bytes) && build.bytes > 0,
  'Build receipt differs from the independently approved read-only metadata package.');
  const codeSha256 = Buffer.from(approvedPackageSha256, 'hex').toString('base64');
  requireMatch(build.codeSha256Base64 === codeSha256, 'Build receipt SHA-256 representations differ.');
  requireMatch(typeof approvedReaderGroup === 'string' && /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})(?![\s\S])/.test(approvedReaderGroup),
    'Pass the approved reader security group ID.');
  requireMatch(Buffer.isBuffer(captureBytes) && captureBytes.length <= maxBytes
    && typeof captureSha256 === 'string' && sha256(captureBytes) === captureSha256,
  'AWS capture differs from its independently recorded SHA-256.');

  const capture = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(captureBytes));
  requireMatch(isDeepStrictEqual(Object.keys(capture ?? {}).sort(), ['Concurrency', 'Configuration']),
    'Pass the projected Lambda configuration and concurrency response only.');
  const { Configuration: config, Concurrency: concurrency } = capture;
  requireMatch(config?.FunctionArn === functionArn && config.FunctionName === fn.FunctionName && config.Version === '$LATEST'
    && config.State === 'Active' && config.LastUpdateStatus === 'Successful'
    && typeof config.RevisionId === 'string' && /^[0-9a-z-]{1,128}(?![\s\S])/i.test(config.RevisionId),
  'Lambda did not report the exact active metadata function after a successful update.');
  requireMatch(config.PackageType === 'Zip' && config.CodeSha256 === codeSha256 && config.CodeSize === build.bytes,
    'Lambda code does not match the approved package.');
  requireMatch(config.Role === roleArn && config.Runtime === fn.Runtime && config.Handler === fn.Handler
    && config.Timeout === fn.Timeout && config.MemorySize === fn.MemorySize
    && isDeepStrictEqual(config.Architectures, fn.Architectures)
    && isDeepStrictEqual(config.Environment, fn.Environment)
    && emptyList(config.Layers) && emptyList(config.FileSystemConfigs) && !config.DurableConfig && !config.DeadLetterConfig?.TargetArn
    && (config.KMSKeyArn === undefined || config.KMSKeyArn === ''),
  'Lambda execution configuration differs from the read-only plan.');
  const network = config.VpcConfig;
  requireMatch(network?.VpcId === vpcId && isDeepStrictEqual(network.SecurityGroupIds, [approvedReaderGroup])
    && Array.isArray(network.SubnetIds) && isDeepStrictEqual([...network.SubnetIds].sort(), [...fn.VpcConfig.SubnetIds].sort())
    && (network.Ipv6AllowedForDualStack === false || network.Ipv6AllowedForDualStack === undefined),
  'Lambda private placement differs from the reviewed binding.');
  requireMatch(concurrency?.ReservedConcurrentExecutions === fn.ReservedConcurrentExecutions,
    'Metadata Lambda reserved concurrency differs from the approved limit.');

  return {
    schema: 'orio.metadata_lambda_readback.v1',
    functionArn,
    functionRevision: config.RevisionId,
    packageSha256: approvedPackageSha256,
    captureSha256,
    reservedConcurrentExecutions: fn.ReservedConcurrentExecutions,
    financialExecutionEnabled: false,
    deploymentAuthorized: false,
  };
}

function readInput(path) {
  const info = statSync(path);
  requireMatch(info.isFile() && info.size <= maxBytes, 'Expected a bounded local JSON input.');
  const bytes = readFileSync(path);
  requireMatch(bytes.length <= maxBytes, 'Local JSON input exceeds its size bound.');
  return bytes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [buildFile, approvedPackageSha256, readerGroup, captureFile, captureSha256] = process.argv.slice(2);
    requireMatch(process.argv.length === 7,
      'Pass the build receipt, approved ZIP SHA-256, reader security group, projected AWS capture and capture SHA-256.');
    const build = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readInput(buildFile)));
    const result = verifyMetadataLambdaReadback(build, approvedPackageSha256, readerGroup, readInput(captureFile), captureSha256);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Expected valid JSON evidence.' : error.message);
    process.exitCode = 1;
  }
}
