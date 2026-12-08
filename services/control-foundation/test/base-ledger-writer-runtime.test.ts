import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { baseLedgerRolePolicy } from '../src/base-ledger-policy.ts';
import { createBaseLedgerWriterHandler } from '../src/base-ledger-writer-runtime.ts';
import { HttpsBaseLedgerWriterReader } from '../src/chain-rpc.ts';

const versionArn = 'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-prod:4';
const action = { action: 'import-finalized-base-step' };
const context = { invokedFunctionArn: versionArn, getRemainingTimeInMillis: () => 120_000 };

test('AWS writer is paused and only reaches the bound database and private RPC interfaces', async () => {
  const path = new URL('../../../infrastructure/aws/base-ledger-writer.json', import.meta.url);
  const { Resources: resources, Rules: rules } = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(Object.keys(resources).sort(), ['DatabaseIngress', 'Logs', 'PrimaryRpcEndpoint', 'Role',
    'RpcEndpointGroup', 'RpcEndpointIngress', 'SecondaryRpcEndpoint', 'Version', 'WorkerGroup', 'Writer']);
  assert(Object.values(resources).every(resource => (resource as { Condition: string }).Condition === 'Target'));
  const reviewed = baseLedgerRolePolicy('writer', 'db-ABCDEFGHIJK');
  const role = resources.Role.Properties;
  const [policy] = role.Policies;
  assert.equal(role.Policies.length, 1);
  assert.equal(role.RoleName, reviewed.roleArn.split('/').at(-1));
  assert.deepEqual(role.AssumeRolePolicyDocument, reviewed.trust);
  assert.equal(policy.PolicyName, 'OrioBaseLedgerExactRuntime');
  assert.equal(policy.PolicyDocument.Statement[0].Resource['Fn::Sub'],
    reviewed.dbUserArn.replace('db-ABCDEFGHIJK', '${DatabaseResourceId}'));
  policy.PolicyDocument.Statement[0].Resource = reviewed.dbUserArn;
  assert.deepEqual(policy.PolicyDocument, reviewed.permissions);

  const writer = resources.Writer.Properties;
  assert.equal(writer.FunctionName, reviewed.functionArn.split(':').at(-1));
  assert.equal(writer.ReservedConcurrentExecutions, 0);
  assert.equal(writer.Environment.Variables.ORIO_LEDGER_MODE, 'BASE_LEDGER_PAUSED');
  assert.deepEqual(writer.Environment.Variables.ORIO_LEDGER_INSTALL_AUTHORIZATION_ID, { Ref: 'AuthorizationId' });
  assert.deepEqual(writer.VpcConfig, { SubnetIds: { Ref: 'PrivateComputeSubnets' }, SecurityGroupIds: [{ Ref: 'WorkerGroup' }] });
  assert.deepEqual(writer.Code, { S3Bucket: { Ref: 'ArtifactBucket' }, S3ObjectVersion: { Ref: 'ArtifactVersion' },
    S3Key: { 'Fn::Sub': 'base-ledger-writer/${ArtifactSha256}.zip' } });
  assert.deepEqual(resources.Version.Properties.CodeSha256, { Ref: 'CodeSha256' });
  assert.deepEqual(resources.WorkerGroup.Properties.SecurityGroupEgress, [
    { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, DestinationSecurityGroupId: { Ref: 'DatabaseGroup' } },
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, DestinationSecurityGroupId: { Ref: 'RpcEndpointGroup' } },
  ]);
  for (const [group, port] of [['Database', 5432], ['RpcEndpoint', 443]] as const)
    assert.deepEqual(resources[`${group}Ingress`].Properties, { GroupId: { Ref: `${group}Group` },
      SourceSecurityGroupId: { Ref: 'WorkerGroup' }, IpProtocol: 'tcp', FromPort: port, ToPort: port });
  for (const endpoint of ['Primary', 'Secondary'])
    assert.deepEqual(resources[`${endpoint}RpcEndpoint`].Properties, { VpcEndpointType: 'Interface', VpcId: { Ref: 'Vpc' },
      ServiceName: { Ref: `${endpoint}RpcService` }, PrivateDnsEnabled: true, SubnetIds: { Ref: 'PrivateComputeSubnets' },
      SecurityGroupIds: [{ Ref: 'RpcEndpointGroup' }] });
  assert.deepEqual(rules.DistinctRpcServices.Assertions[0].Assert,
    { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'PrimaryRpcService' }, { Ref: 'SecondaryRpcService' }] }] });
});

test('only the published writer can run a fixed step, and it returns a limited result', async () => {
  let calls = 0;
  const writer = createBaseLedgerWriterHandler(versionArn, async () => {
    calls++;
    return { state: 'CLAIM_IMPORTED', throughBlock: '123', privateFixture: 'must stay private' };
  });
  for (const event of [null, { action: 'sign' }, { ...action, transactionHash: 'other' }, { ...action, source: 'other' }])
    assert.deepEqual(await writer(event, context), { ok: false, error: 'BASE_LEDGER_WRITE_REQUEST_REJECTED' });
  assert.deepEqual(await writer(action, { ...context, invokedFunctionArn: versionArn.replace(/4$/, '$LATEST') }),
    { ok: false, error: 'BASE_LEDGER_WRITE_REQUEST_REJECTED' });
  assert.deepEqual(await writer(action, { ...context, getRemainingTimeInMillis: () => 59_999 }),
    { ok: false, error: 'BASE_LEDGER_WRITE_REQUEST_REJECTED' });
  assert.equal(calls, 0);
  assert.deepEqual(await writer(action, context), { ok: true, state: 'CLAIM_IMPORTED', throughBlock: '123',
    financialExecutionEnabledByWorker: false });
  assert.equal(calls, 1);
  const failed = createBaseLedgerWriterHandler(versionArn, async () => { throw Error('untrusted secret-shaped message'); });
  assert.deepEqual(await failed(action, context), { ok: false, error: 'BASE_LEDGER_IMPORT_RECONCILIATION_REQUIRED' });
});

const batchAction = { action: 'import-finalized-base-batch' };

test('bounded catch-up runs sequential steps and stops at the fixed invocation cap', async () => {
  let calls = 0;
  let active = 0;
  const writer = createBaseLedgerWriterHandler(versionArn, async () => {
    assert.equal(++active, 1);
    await Promise.resolve();
    active--;
    return { state: 'EMPTY_ADVANCED', throughBlock: String(++calls), privateFixture: 'must stay private' };
  });
  assert.equal((await writer({ ...batchAction, maximumSteps: 1000 }, context)).ok, false);
  assert.equal((await writer(batchAction, { ...context, invokedFunctionArn: versionArn.replace(/4$/, '$LATEST') })).ok, false);
  assert.equal(calls, 0);
  assert.deepEqual(await writer(batchAction, context), {
    ok: true, completedSteps: 8, stop: 'STEP_LIMIT', lastConfirmed: { state: 'EMPTY_ADVANCED', throughBlock: '8' },
    financialExecutionEnabledByWorker: false,
  });
  assert.equal(calls, 8);
});

test('bounded catch-up stops at waiting, rechecks time for every step and reports confirmed progress on failure', async () => {
  let calls = 0;
  const waiting = createBaseLedgerWriterHandler(versionArn, async () => {
    calls++;
    return { state: 'WAITING', throughBlock: '123' };
  });
  assert.deepEqual(await waiting(batchAction, context), {
    ok: true, completedSteps: 1, stop: 'WAITING', lastConfirmed: { state: 'WAITING', throughBlock: '123' },
    financialExecutionEnabledByWorker: false,
  });
  assert.equal(calls, 1);

  calls = 0;
  const timed = createBaseLedgerWriterHandler(versionArn, async () => {
    calls++;
    return { state: 'EXECUTION_IMPORTED', throughBlock: '123' };
  });
  assert.deepEqual(await timed(batchAction, { ...context, getRemainingTimeInMillis: () => calls ? 59_999 : 60_000 }), {
    ok: true, completedSteps: 1, stop: 'TIME_BUDGET', lastConfirmed: { state: 'EXECUTION_IMPORTED', throughBlock: '123' },
    financialExecutionEnabledByWorker: false,
  });

  calls = 0;
  const failing = createBaseLedgerWriterHandler(versionArn, async () => {
    if (calls++) throw Error('private provider details');
    return { state: 'CLAIM_IMPORTED', throughBlock: '123' };
  });
  assert.deepEqual(await failing(batchAction, context), {
    ok: false, error: 'BASE_LEDGER_IMPORT_RECONCILIATION_REQUIRED', completedSteps: 1,
    lastConfirmed: { state: 'CLAIM_IMPORTED', throughBlock: '123' }, financialExecutionEnabledByWorker: false,
  });
  assert.equal(calls, 2);
});

test('writer RPC rejects broadcasting, latest price calls, and unrestricted logs before transport', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2105' });
  };
  const reader = new HttpsBaseLedgerWriterReader({ sourceId: 'writer.example', endpoint: 'https://writer.example/' }, transport);
  const call = reader.request.bind(reader) as (method: string, params: unknown[]) => Promise<unknown>;
  await assert.rejects(call('eth_sendRawTransaction', ['0x00']), /Unsupported read-only/);
  await assert.rejects(call('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2104' }]), /Unsupported read-only/);
  await assert.rejects(call('eth_call', [{ to: '0x' + 'aa'.repeat(20), data: '0x313ce567' }, 'latest']), /Unsupported read-only/);
  assert.equal(calls, 0);
  assert.equal(await call('eth_chainId', []), '0x2105');
});
