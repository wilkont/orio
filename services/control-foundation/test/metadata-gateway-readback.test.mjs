import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyMetadataGatewayReadback } from '../scripts/verify-metadata-gateway-readback.mjs';

const apiId = 'fixtureabc';
const account = '720232346199';
const endpoint = `https://${apiId}.execute-api.us-east-1.amazonaws.com`;
const functionArn = `arn:aws:lambda:us-east-1:${account}:function:orio-spc-3-protocol-metadata`;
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
  const run = capture => {
    const bytes = Buffer.from(JSON.stringify(capture));
    writeFileSync(capturePath, bytes);
    return spawnSync(process.execPath, [script, apiId, capturePath, hash(bytes)], { encoding: 'utf8', timeout: 5000 });
  };
  const valid = run(fixture());
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).matchedPublicGetPaths, 4);
  const malformed = fixture();
  malformed.LambdaPolicy.Policy = 'malformed-policy-fixture-private-value';
  const denied = run(malformed);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.equal(denied.stderr.trim(), 'Gateway observation refused.');
});
