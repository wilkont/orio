import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { metadataPackageProjection, verifyMetadataGatewayReadback } from '../scripts/verify-metadata-gateway-readback.mjs';
import { collectMetadataGatewayReadback } from '../scripts/collect-metadata-gateway-readback.mjs';
import { qualifyMetadataPublicBinding } from '../scripts/qualify-metadata-public-binding.mjs';
import { verifyMetadataLambdaReadback } from '../scripts/verify-metadata-lambda-readback.mjs';
import { verifyMetadataReleaseBinding } from '../scripts/verify-metadata-release-binding.mjs';
import { observation, readerGroup, receipt } from './fixtures/metadata-lambda-readback.mjs';

const apiId = '0yer5gvdw3';
const account = '720232346199';
const roleId = 'AROA' + 'A'.repeat(17);
const endpoint = `https://${apiId}.execute-api.us-east-1.amazonaws.com`;
const functionArn = `arn:aws:lambda:us-east-1:${account}:function:orio-spc-3-protocol-metadata`;
const packagePin = 'a'.repeat(64);
const packageObservation = { FunctionArn: functionArn, Version: '$LATEST', PackageType: 'Zip',
  State: 'Active', LastUpdateStatus: 'Successful', RevisionId: 'fixture-revision-1',
  CodeSha256: Buffer.from(packagePin, 'hex').toString('base64') };
const paths = ['/health', '/ready', '/v1/protocol/policy', '/v1/protocol/master'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

const integrationExtension = 'x-amazon-apigateway-integration';
const sharedExtension = 'x-amazon-apigateway-integrations';
function deployedDefinition() {
  const integration = { type: 'aws_proxy', httpMethod: 'POST', payloadFormatVersion: '2.0', timeoutInMillis: 10000,
    uri: `arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${functionArn}/invocations`,
    connectionType: 'INTERNET' };
  return {
    openapi: '3.0.1',
    info: { title: 'orio-spc-3-public-protocol-metadata', version: '1' },
    servers: [{ url: endpoint + '/{basePath}', variables: { basePath: { default: '' } } }],
    paths: Object.fromEntries(paths.map(path => [path, { get: {
      responses: { default: { description: 'Default response' } },
      [integrationExtension]: { $ref: `#/components/${sharedExtension}/metadata42` },
    } }])),
    components: { [sharedExtension]: { metadata42: integration } },
    'x-amazon-apigateway-cors': {
      allowOrigins: ['https://www.orio.io', 'https://orio.io'], allowMethods: ['GET'], maxAge: 300,
    },
    'x-amazon-apigateway-importexport-version': '1.0',
  };
}

function fixture() {
  const stage = { StageName: '$default', AutoDeploy: true, DeploymentId: 'deploy123', LastUpdatedDate: '2026-12-29T05:00:00Z',
    DefaultRouteSettings: { ThrottlingBurstLimit: 2, ThrottlingRateLimit: 1, DetailedMetricsEnabled: false },
    RouteSettings: {}, StageVariables: {} };
  return {
    CallerAccount: account,
    Api: { ApiId: apiId, ApiEndpoint: endpoint, Name: 'orio-spc-3-public-protocol-metadata', ProtocolType: 'HTTP',
      IpAddressType: 'ipv4', DisableExecuteApiEndpoint: false, CorsConfiguration: {
        AllowOrigins: ['https://www.orio.io', 'https://orio.io'], AllowMethods: ['GET'], AllowCredentials: false, MaxAge: 300,
      } },
    StagesBefore: { Items: [structuredClone(stage)] },
    StagesAfter: { Items: [structuredClone(stage)] },
    StageExport: { ApiId: apiId, StageName: '$default', Definition: deployedDefinition() },
    Deployment: { DeploymentId: stage.DeploymentId, DeploymentStatus: 'DEPLOYED', AutoDeployed: true },
    Routes: { Items: paths.map((path, i) => ({ RouteId: 'route' + i, RouteKey: 'GET ' + path, AuthorizationType: 'NONE', Target: 'integrations/metadata42' })) },
    Integrations: { Items: [{ IntegrationId: 'metadata42', IntegrationType: 'AWS_PROXY', IntegrationMethod: 'POST',
      IntegrationUri: functionArn, PayloadFormatVersion: '2.0', TimeoutInMillis: 10000, ConnectionType: 'INTERNET' }] },
    LambdaPolicy: { RevisionId: 'fixture-revision', Policy: JSON.stringify({ Version: '2012-10-17', Statement: paths.map((path, i) => ({
      Sid: 'InvokeMetadata' + i, Effect: 'Allow', Principal: { Service: 'apigateway.amazonaws.com' }, Action: 'lambda:InvokeFunction',
      Resource: functionArn, Condition: { StringEquals: { 'AWS:SourceAccount': account },
        ArnLike: { 'AWS:SourceArn': `arn:aws:execute-api:us-east-1:${account}:${apiId}/*/GET${path}` } },
    })) }) },
  };
}

function verify(capture) {
  const bytes = Buffer.from(JSON.stringify(capture));
  return verifyMetadataGatewayReadback(apiId, bytes, hash(bytes));
}

test('correlates separately pinned Gateway and full Lambda evidence to one read-only release revision', () => {
  const gateway = fixture();
  gateway.LambdaPackageBefore = packageObservation;
  gateway.LambdaPackageAfter = packageObservation;
  const gatewayBytes = Buffer.from(JSON.stringify(gateway));
  const lambda = observation();
  lambda.Configuration.RevisionId = packageObservation.RevisionId;
  const lambdaBytes = Buffer.from(JSON.stringify(lambda));
  const buildBytes = Buffer.from(JSON.stringify(receipt));
  const pins = { apiId, readerGroup, packageSha256: packagePin, buildBytes, buildSha256: hash(buildBytes), gatewayBytes,
    gatewaySha256: hash(gatewayBytes), lambdaBytes, lambdaSha256: hash(lambdaBytes) };
  const bound = verifyMetadataReleaseBinding(pins);
  assert.deepEqual(bound, {
    schema: 'orio.metadata_release_binding.v1', apiEndpoint: endpoint, deploymentId: 'deploy123',
    functionRevision: packageObservation.RevisionId, packageSha256: packagePin, buildReceiptSha256: pins.buildSha256,
    gatewayCaptureSha256: pins.gatewaySha256,
    lambdaCaptureSha256: pins.lambdaSha256, matchedDeployedGetPaths: 4, reservedConcurrentExecutions: 2,
    historicalObservation: true, effectiveDatabaseGrantsVerified: false, financialExecutionEnabled: false, deploymentAuthorized: false,
  });
  assert.doesNotMatch(JSON.stringify(bound), /arn:aws|ORIO_DATABASE|subnet-/);

  lambda.Configuration.RevisionId = 'fixture-different-revision';
  const staleBytes = Buffer.from(JSON.stringify(lambda));
  const stalePin = hash(staleBytes);
  assert.equal(verifyMetadataLambdaReadback(receipt, packagePin, readerGroup, staleBytes, stalePin).functionRevision,
    'fixture-different-revision');
  assert.throws(() => verifyMetadataReleaseBinding({ ...pins, lambdaBytes: staleBytes, lambdaSha256: stalePin }),
    /different function revisions/);
  for (const pin of ['buildSha256', 'gatewaySha256', 'lambdaSha256']) {
    assert.throws(() => verifyMetadataReleaseBinding({ ...pins, [pin]: 'b'.repeat(64) }), /independently recorded SHA-256/);
  }
  assert.throws(() => verifyMetadataReleaseBinding({ ...pins, packageSha256: undefined }), /approved metadata ZIP/);
  const gatewayOnly = Buffer.from(JSON.stringify(fixture()));
  assert.throws(() => verifyMetadataReleaseBinding({ ...pins, gatewayBytes: gatewayOnly, gatewaySha256: hash(gatewayOnly) }),
    /both package observations/);

  const directory = mkdtempSync(join(tmpdir(), 'orio-metadata-binding-'));
  try {
    const buildFile = join(directory, 'build.json');
    const gatewayFile = join(directory, 'gateway.json');
    const lambdaFile = join(directory, 'lambda.json');
    writeFileSync(buildFile, JSON.stringify(receipt));
    writeFileSync(gatewayFile, gatewayBytes);
    writeFileSync(lambdaFile, lambdaBytes);
    const script = fileURLToPath(new URL('../scripts/verify-metadata-release-binding.mjs', import.meta.url));
    const command = [script, apiId, readerGroup, packagePin, buildFile, pins.buildSha256, gatewayFile, pins.gatewaySha256, lambdaFile];
    const accepted = spawnSync(process.execPath, [...command, pins.lambdaSha256], { encoding: 'utf8' });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), bound);
    writeFileSync(lambdaFile, staleBytes);
    const refused = spawnSync(process.execPath, [...command, stalePin], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /different function revisions/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function awsFixture(capture, { identityAccount = account, identityRoleId = roleId,
  exportFailure = false, policyChanged = false, callerChanged = false, packageReadbacks = [] } = {}) {
  const requests = [];
  let exportPath;
  let stageReads = 0;
  let policyReads = 0;
  let identityReads = 0;
  let packageReads = 0;
  function invoke(args) {
    requests.push(args);
    const [service, operation] = args;
    if (operation === 'export-api') {
      assert.equal(service, 'apigatewayv2');
      assert.deepEqual(args.slice(2, -1), ['--api-id', apiId, '--stage-name', '$default',
        '--output-type', 'JSON', '--specification', 'OAS30', '--include-extensions']);
      exportPath = args.at(-1);
      writeFileSync(exportPath, JSON.stringify(capture.StageExport.Definition), { flag: 'wx' });
      if (exportFailure) throw new Error('synthetic export failure');
      return Buffer.alloc(0);
    }
    if (service === 'sts' && operation === 'get-caller-identity') {
      const session = callerChanged && identityReads++ > 0 ? 'changed' : 'session';
      return Buffer.from(JSON.stringify({ Account: identityAccount,
        Arn: `arn:aws:sts::${identityAccount}:assumed-role/fixture/${session}`, UserId: `${identityRoleId}:${session}` }));
    }
    if (service === 'lambda' && operation === 'get-policy') {
      const policy = policyChanged && policyReads++ > 0
        ? { ...capture.LambdaPolicy, RevisionId: 'changed' } : capture.LambdaPolicy;
      return Buffer.from(JSON.stringify(policy));
    }
    if (service === 'lambda' && operation === 'get-function-configuration') {
      assert.deepEqual(args.slice(2), ['--function-name', functionArn, '--query', metadataPackageProjection]);
      assert.ok(!/Environment|CodeLocation/.test(args.at(-1)));
      return Buffer.from(JSON.stringify(packageReadbacks[packageReads++]));
    }
    const result = {
      'apigatewayv2 get-api': capture.Api,
      'apigatewayv2 get-deployment': capture.Deployment,
      'apigatewayv2 get-integrations': capture.Integrations,
      'apigatewayv2 get-routes': capture.Routes,
    }[`${service} ${operation}`];
    if (service === 'apigatewayv2' && operation === 'get-stages') {
      return Buffer.from(JSON.stringify(stageReads++ === 0 ? capture.StagesBefore : capture.StagesAfter));
    }
    assert.notEqual(result, undefined, 'all AWS calls must come from the reviewed readback sequence');
    return Buffer.from(JSON.stringify(result));
  }
  return { invoke, requests, get exportPath() { return exportPath; } };
}

test('brackets public readiness and the admitted burst with matching scoped AWS observations', async () => {
  const lambda = observation();
  lambda.Configuration.RevisionId = packageObservation.RevisionId;
  const lambdaBytes = Buffer.from(JSON.stringify(lambda));
  const buildBytes = Buffer.from(JSON.stringify(receipt));
  const bodies = new Map([
    ['/health', '{"status":"ok"}'],
    ['/ready', '{"status":"ok","service":"protocol-metadata"}'],
    ['/v1/protocol/policy', '{"financialExecutionEnabled":false}'],
    ['/v1/protocol/master', '{"master":{},"financialExecutionEnabled":false}'],
  ]);
  const baseline = bodyMap => Buffer.from(JSON.stringify({ financialExecutionEnabled: false,
    serial: [...bodyMap].map(([path, body]) => ({ path, http: 200, bodySha256: hash(body) })),
  }));
  function setup(afterCapture = fixture(), afterPackage = packageObservation, bodyMap = bodies) {
    const before = awsFixture(fixture(), { packageReadbacks: [packageObservation, packageObservation] });
    const after = awsFixture(afterCapture, { packageReadbacks: [afterPackage, afterPackage] });
    const requested = [];
    const baselineBytes = baseline(bodyMap);
    const pins = { apiId, roleId, readerGroup, packageSha256: packagePin, buildBytes, buildSha256: hash(buildBytes),
      lambdaBytes, lambdaSha256: hash(lambdaBytes), baselineBytes, baselineSha256: hash(baselineBytes) };
    let client = before;
    const run = () => qualifyMetadataPublicBinding(pins, args => client.invoke(args), {
      pause: async () => {},
      fetchResponse: async (url, { method, cache }) => {
        assert.equal(before.requests.length, 13);
        assert.equal(after.requests.length, 0);
        assert.equal(method, 'GET');
        assert.equal(cache, 'no-store');
        client = after;
        const path = new URL(url).pathname;
        requested.push(path);
        return new Response(bodyMap.get(path));
      },
    });
    return { run, requested, after };
  }

  const stable = setup();
  const result = await stable.run();
  assert.equal(result.collectionMode, 'in_process');
  assert.deepEqual(stable.requested, [...paths, '/ready', '/v1/protocol/master']);
  assert.equal(stable.after.requests.length, 13);
  assert.equal(result.binding.deploymentId, 'deploy123');
  assert.equal(result.binding.functionRevision, packageObservation.RevisionId);
  for (const capture of [result.gatewayBefore, result.gatewayAfter]) {
    assert.equal(hash(Buffer.from(capture.captureBase64, 'base64')), capture.captureSha256);
  }
  for (const authority of ['effectiveDatabaseGrantsVerified', 'financialExecutionEnabled', 'deploymentAuthorized']) {
    assert.equal(result[authority], false);
  }

  const changed = fixture();
  for (const stages of [changed.StagesBefore, changed.StagesAfter]) stages.Items[0].DeploymentId = 'deploy456';
  changed.Deployment.DeploymentId = 'deploy456';
  await assert.rejects(setup(changed).run(), /not bracketed/);
  const differentObservation = fixture();
  differentObservation.Api.Description = 'Changed during probe';
  await assert.rejects(setup(differentObservation).run(), /not bracketed/);
  await assert.rejects(setup(fixture(), { ...packageObservation, RevisionId: 'fixture-new-revision' }).run(),
    /different function revisions/);

  const notReady = new Map(bodies);
  notReady.set('/ready', '{"status":"pending","service":"protocol-metadata"}');
  const invalidReady = setup(fixture(), packageObservation, notReady);
  await assert.rejects(invalidReady.run(), /readiness did not confirm/);
  assert.equal(invalidReady.after.requests.length, 0);
});

test('collects the stage export between stable AWS reads and removes temporary data', () => {
  const mock = awsFixture(fixture());
  const { bytes, sha256 } = collectMetadataGatewayReadback(apiId, roleId, mock.invoke);
  assert.equal(verifyMetadataGatewayReadback(apiId, bytes, sha256).matchedDeployedGetPaths, 4);
  assert.deepEqual(mock.requests.map(args => args.slice(0, 2).join(' ')), [
    'sts get-caller-identity', 'apigatewayv2 get-stages', 'apigatewayv2 get-api',
    'apigatewayv2 get-deployment', 'apigatewayv2 get-integrations', 'apigatewayv2 get-routes',
    'lambda get-policy', 'apigatewayv2 export-api', 'lambda get-policy',
    'apigatewayv2 get-stages', 'sts get-caller-identity',
  ]);
  assert.deepEqual(mock.requests[3].slice(2), ['--api-id', apiId, '--deployment-id', 'deploy123']);
  assert.deepEqual(mock.requests[6].slice(2), ['--function-name', functionArn]);
  assert.deepEqual(mock.requests[8], mock.requests[6]);
  for (const index of [1, 4, 5, 9]) {
    assert.deepEqual(mock.requests[index].slice(2), ['--api-id', apiId, '--no-paginate']);
  }
  assert.equal(existsSync(mock.exportPath), false);
});

test('ties the deployed stage to the same approved metadata ZIP and revision throughout capture', () => {
  const mock = awsFixture(fixture(), { packageReadbacks: [packageObservation, packageObservation] });
  const { bytes, sha256 } = collectMetadataGatewayReadback(apiId, roleId, mock.invoke, packagePin);
  const result = verifyMetadataGatewayReadback(apiId, bytes, sha256, packagePin);
  assert.equal(result.schema, 'orio.metadata_gateway_readback.v3');
  assert.equal(result.packageSha256, packagePin);
  assert.equal(result.functionRevision, packageObservation.RevisionId);
  assert.equal(result.deploymentAuthorized, false);
  const operations = mock.requests.map(args => args[1]);
  assert.deepEqual(operations.slice(0, 3), ['get-caller-identity', 'get-function-configuration', 'get-stages']);
  assert.deepEqual(operations.slice(-3), ['get-stages', 'get-function-configuration', 'get-caller-identity']);
  assert.equal(existsSync(mock.exportPath), false);
  assert.throws(() => verifyMetadataGatewayReadback(apiId, bytes, sha256), /projected read-only/);
  const tampered = JSON.parse(bytes);
  delete tampered.LambdaPackageAfter;
  const partial = Buffer.from(JSON.stringify(tampered));
  assert.throws(() => verifyMetadataGatewayReadback(apiId, partial, hash(partial), packagePin), /both package observations/);
  assert.throws(() => verifyMetadataGatewayReadback(apiId, bytes, sha256, 'b'.repeat(64)), /exact active approved/);
});

test('refuses drift or data beyond the projected Lambda package identity', () => {
  for (const drift of [{ CodeSha256: 'different' }, { LastUpdateStatus: 'InProgress' },
    { FunctionArn: functionArn + ':alias' }, { RevisionId: 'fixture-revision-2' }, { Environment: {} }]) {
    const mock = awsFixture(fixture(), { packageReadbacks: [packageObservation, { ...packageObservation, ...drift }] });
    assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, mock.invoke, packagePin),
      /exact active approved|revision changed/);
    assert.equal(existsSync(mock.exportPath), false);
  }
  const mock = awsFixture(fixture());
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, mock.invoke, 'unreviewed'), /approved metadata ZIP/);
  assert.equal(mock.requests.length, 0);
});

test('stops the collector on a wrong target, role, account or incomplete initial stage inventory', () => {
  const foreign = awsFixture(fixture(), { identityAccount: '111122223333' });
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, foreign.invoke), /reviewed account and IAM role ID/);
  assert.equal(foreign.requests.length, 1);
  const unapprovedRole = awsFixture(fixture(), { identityRoleId: 'AROA' + 'B'.repeat(17) });
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, unapprovedRole.invoke), /reviewed account and IAM role ID/);
  assert.equal(unapprovedRole.requests.length, 1);
  const unapprovedTarget = awsFixture(fixture());
  assert.throws(() => collectMetadataGatewayReadback('different1', roleId, unapprovedTarget.invoke), /reviewed API ID/);
  assert.equal(unapprovedTarget.requests.length, 0);
  const capture = fixture();
  capture.StagesBefore.NextToken = 'truncated';
  const paginated = awsFixture(capture);
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, paginated.invoke), /complete read/);
  assert.equal(paginated.requests.length, 2);
});

test('refuses deployment drift and cleans up the export even on refusal or AWS failure', () => {
  const capture = fixture();
  capture.StagesAfter.Items[0].DeploymentId = 'changed';
  const drifted = awsFixture(capture);
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, drifted.invoke), /same deployed revision/);
  assert.equal(existsSync(drifted.exportPath), false);

  const failed = awsFixture(fixture(), { exportFailure: true });
  assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, failed.invoke), /synthetic export failure/);
  assert.equal(existsSync(failed.exportPath), false);
  assert.equal(failed.requests.length, 8);
  for (const [options, message] of [[{ policyChanged: true }, /policy changed/], [{ callerChanged: true }, /caller changed/]]) {
    const changed = awsFixture(fixture(), options);
    assert.throws(() => collectMetadataGatewayReadback(apiId, roleId, changed.invoke), message);
    assert.equal(existsSync(changed.exportPath), false);
  }
});

test('matches the approved metadata gateway and emits only bounded deployment evidence', () => {
  const capture = fixture();
  const result = verify(capture);
  assert.deepEqual(result, {
    schema: 'orio.metadata_gateway_readback.v2', apiEndpoint: endpoint, deploymentId: 'deploy123',
    captureSha256: hash(Buffer.from(JSON.stringify(capture))), matchedPublicGetPaths: 4, matchedDeployedGetPaths: 4,
    deploymentAuthorized: false,
  });
  assert.doesNotMatch(JSON.stringify(result), /InvokeMetadata|arn:aws|orio\.io|metadata42/);
  assert.throws(() => verifyMetadataGatewayReadback(apiId, Buffer.from('{}'), 'b'.repeat(64)), /capture differs/);
});

test('accepts documented inline integrations and a literal default-stage endpoint', () => {
  const capture = fixture();
  const doc = capture.StageExport.Definition;
  const inline = { ...doc.components[sharedExtension].metadata42, uri: functionArn };
  delete doc.components;
  doc.servers = [{ url: endpoint }];
  for (const path of paths) doc.paths[path].get[integrationExtension] = structuredClone(inline);
  assert.equal(verify(capture).matchedDeployedGetPaths, 4);
});

test('refuses a changed deployed API even if the current API inventory matches', () => {
  const changes = [
    [capture => { delete capture.StageExport; }, /projected read-only/],
    [capture => { capture.StageExport.StageName = 'preview'; }, /reviewed OpenAPI routes/],
    [capture => { capture.StageExport.ApiId = 'different1'; }, /reviewed OpenAPI routes/],
    [(_capture, doc) => { delete doc.paths['/ready']; }, /reviewed OpenAPI routes/],
    [(_capture, doc) => { doc.paths['/ready'].post = {}; }, /unexpected method/],
    [(_capture, doc) => { doc.paths['/ready'].get.security = [{ authorizer: [] }]; }, /authorization/],
    [(_capture, doc) => { doc.paths['/ready'].get[integrationExtension].$ref = 'https://example.test/integration'; }, /integration reference/],
    [(_capture, doc) => { doc.servers[0].variables.basePath.default = 'preview'; }, /different API endpoint/],
    [(_capture, doc) => { doc['x-amazon-apigateway-cors'].allowOrigins.push('*'); }, /different CORS/],
    [(_capture, doc) => { doc['x-amazon-apigateway-cors'].allowOrigins.push({ toString: false }); }, /different CORS/],
    [(_capture, doc) => { doc.components.securitySchemes = {}; }, /unexpected components/],
    [(_capture, doc) => { doc.components.schemas = { Other: {} }; }, /unexpected components/],
    [(_capture, doc) => { doc.components[sharedExtension].extra = {}; }, /unexpected components/],
    [(_capture, doc) => { doc.components[sharedExtension].metadata42.uri = functionArn + ':preview'; }, /function directly/],
    [(_capture, doc) => { doc.components[sharedExtension].metadata42.timeoutInMillis = 30000; }, /function directly/],
    [(_capture, doc) => { doc.components[sharedExtension].metadata42.requestParameters = {}; }, /function directly/],
  ];
  for (const [change, message] of changes) {
    const capture = fixture();
    change(capture, capture.StageExport.Definition);
    assert.throws(() => verify(capture), message);
  }
});

test('rejects changed controls even if the modified capture is independently pinned', () => {
  for (const [change, message] of [
    [r => { r.CallerAccount = '111122223333'; }, /endpoint, account or CORS/],
    [r => { r.Api.ApiEndpoint += '/another'; }, /endpoint, account or CORS/],
    [r => { r.Api.CorsConfiguration.AllowOrigins.push('*'); }, /endpoint, account or CORS/],
    [r => { r.StagesBefore.Items.push({ StageName: 'other' }); }, /stage inventory/],
    [r => { r.StagesBefore.NextToken = false; }, /stage inventory/],
    [r => { r.StagesBefore.Items[0].DefaultRouteSettings.ThrottlingBurstLimit++; }, /stage inventory/],
    [r => { r.StagesAfter.Items[0].RouteSettings['GET /ready'] = {}; }, /stage inventory/],
    [r => { r.StagesAfter.Items[0].DeploymentId = 'another'; }, /same deployed revision/],
    [r => { r.StagesAfter.Items[0].LastUpdatedDate = '2026-12-29T05:01:00Z'; }, /same deployed revision/],
    [r => { r.Deployment.DeploymentStatus = 'PENDING'; }, /same deployed revision/],
    [r => { r.Routes.NextToken = 'truncated'; }, /route inventory/],
    [r => { r.Routes.NextToken = 0; }, /route inventory/],
    [r => { r.Routes.Items[0].RouteKey = '$default'; }, /route inventory/],
    [r => { r.Routes.Items[0].Target = 'integrations/other'; }, /route inventory/],
    [r => { delete r.Routes.Items[0].RouteId; }, /route inventory/],
    [r => { r.Routes.Items[0].AuthorizerId = 'unexpected'; }, /route inventory/],
    [r => { r.Integrations.Items[0].IntegrationUri += ':1'; }, /reviewed direct invocation/],
    [r => { r.Integrations.NextToken = null; }, /reviewed direct invocation/],
    [r => { r.Integrations.Items[0].RequestParameters = { 'overwrite:path': '/other' }; }, /reviewed direct invocation/],
    [r => { r.Integrations.Items[0].CredentialsArn = 'unexpected'; }, /reviewed direct invocation/],
    [r => { delete r.LambdaPolicy.RevisionId; }, /policy and revision/],
  ]) {
    const capture = fixture();
    change(capture);
    assert.throws(() => verify(capture), message);
  }
});

test('refuses wider account, principal, API, verb or path invocation permissions', () => {
  for (const [change, message] of [
    [p => { p.Statement.push(p.Statement[0]); }, /missing or extra/],
    [p => { p.Statement[0].Principal = '*'; }, /not limited/],
    [p => { delete p.Statement[0].Condition.StringEquals; }, /not limited/],
    [p => { p.Statement[0].Resource += ':1'; }, /not limited/],
    [p => { p.Statement[0].Condition.ArnLike['AWS:SourceArn'] = `arn:aws:execute-api:us-east-1:${account}:${apiId}/*/*/*`; }, /four reviewed/],
    [p => { p.Statement[0].Condition.ArnLike['AWS:SourceArn'] = `arn:aws:execute-api:us-east-1:${account}:anotherapi/*/GET/health`; }, /four reviewed/],
    [p => { p.Statement[0].Condition.ArnLike['AWS:SourceArn'] = `arn:aws:execute-api:us-east-1:${account}:${apiId}/*/POST/health`; }, /four reviewed/],
  ]) {
    const capture = fixture();
    const policy = JSON.parse(capture.LambdaPolicy.Policy);
    change(policy);
    capture.LambdaPolicy.Policy = JSON.stringify(policy);
    assert.throws(() => verify(capture), message);
  }
});

test('CLI verifies the sealed capture and suppresses raw malformed policy data', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'orio-metadata-gateway-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const capturePath = join(scratch, 'gateway.json');
  const script = fileURLToPath(new URL('../scripts/verify-metadata-gateway-readback.mjs', import.meta.url));
  const run = (capture, ...pins) => {
    const bytes = Buffer.from(JSON.stringify(capture));
    writeFileSync(capturePath, bytes);
    return spawnSync(process.execPath, [script, apiId, capturePath, hash(bytes), ...pins], { encoding: 'utf8', timeout: 5000 });
  };
  const valid = run(fixture());
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).matchedPublicGetPaths, 4);
  const bound = { ...fixture(), LambdaPackageBefore: packageObservation, LambdaPackageAfter: packageObservation };
  const verified = run(bound, packagePin);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).functionRevision, packageObservation.RevisionId);
  const wrongPackage = run(bound, 'b'.repeat(64));
  assert.equal(wrongPackage.status, 1);
  assert.equal(wrongPackage.stdout, '');
  const malformed = fixture();
  malformed.LambdaPolicy.Policy = 'malformed-policy-fixture-private-value';
  const denied = run(malformed);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.equal(denied.stderr.trim(), 'Gateway observation refused.');
});
