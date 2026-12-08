import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { createBaseLedgerInstallerHandler } from '../src/base-ledger-install-runtime.ts';
import { baseLedgerRolePolicy } from '../src/base-ledger-policy.ts';

const binding = { functionVersionArn: 'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-install:1',
  authorizationId: 'a'.repeat(64), authorizationDigest: 'b'.repeat(64) };
const context = { invokedFunctionArn: binding.functionVersionArn };
const action = { action: 'consume-bound-base-ledger-install' };
const receipt = { status: 'HOSTED_BASE_LEDGER_INSTALL_RECORDED', authorizationId: binding.authorizationId,
  authorizationDigest: binding.authorizationDigest, readbackDigest: 'c'.repeat(64), installedAtMs: '1796689900000',
  financialExecutionEnabled: false };
const login = 'orio_base_ledger_install_worker';

function fixture(options: { wrongLogin?: boolean; noTls?: boolean; wrongReceipt?: boolean; unknownCommit?: boolean } = {}) {
  const commands: string[] = [];
  let connections = 0, releases = 0;
  const client = { query: async (query: string) => {
    commands.push(query);
    if (query.includes('pg_stat_ssl')) return { rows: [{ database: 'orio_base_ledger',
      login: options.wrongLogin ? 'orio_base_admin' : login, active: login, tls: !options.noTls }] };
    if (query.includes('consume_bound_base_install')) return { rowCount: 1, rows: [{
      receipt: options.wrongReceipt ? { ...receipt, authorizationDigest: 'f'.repeat(64) } : receipt,
    }] };
    if (query === 'COMMIT' && options.unknownCommit) throw Error('Opaque fixture database detail');
    return { command: query };
  }, release: () => { releases++; } } as unknown as Pick<PoolClient, 'query' | 'release'>;
  return { handler: createBaseLedgerInstallerHandler(binding, async () => { connections++; return client; }),
    commands, counts: () => [connections, releases] };
}

test('installer accepts only its published version and fixed action before connecting', async () => {
  const f = fixture();
  for (const input of [null, { action: 'sql' }, { ...action, permit: binding.authorizationId },
    { ...action, [Symbol('extra')]: true }]) {
    assert.deepEqual(await f.handler(input, context), { ok: false, error: 'BASE_LEDGER_INSTALL_REQUEST_REJECTED' });
  }
  for (const invokedFunctionArn of [binding.functionVersionArn.replace(/1$/, '$LATEST'),
    binding.functionVersionArn.replace('720232346199', '111111111111')]) {
    assert.deepEqual(await f.handler(action, { invokedFunctionArn }), { ok: false, error: 'BASE_LEDGER_INSTALL_REQUEST_REJECTED' });
  }
  assert.deepEqual(f.counts(), [0, 0]);
  const result = await f.handler(action, context);
  assert.equal(result.ok, true);
  assert.deepEqual(await f.handler(action, context), result);
  assert.equal(f.commands.filter(sql => sql === 'COMMIT').length, 2);
  assert.deepEqual(f.counts(), [2, 2]);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(receipt.readbackDigest));
});

test('installer rolls back a wrong receipt or session and reports missing commit acknowledgement', async () => {
  for (const options of [{ wrongLogin: true }, { noTls: true }, { wrongReceipt: true }, { unknownCommit: true }]) {
    const f = fixture(options);
    assert.deepEqual(await f.handler(action, context), { ok: false, error: 'BASE_LEDGER_INSTALL_RECONCILIATION_REQUIRED' });
    assert.equal(f.commands.at(-1), 'ROLLBACK');
    assert.deepEqual(f.counts(), [1, 1]);
    if (!options.unknownCommit) assert(!f.commands.includes('COMMIT'));
    if (options.wrongLogin || options.noTls) assert(!f.commands.some(q => q.includes('consume_bound_base_install')));
  }
});

test('AWS candidate binds the exact installer role, private route and version, with invocation paused', async () => {
  const file = new URL('../../../infrastructure/aws/base-ledger-install-worker.json', import.meta.url);
  const { Resources: resources } = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(resources).sort(), ['DatabaseIngress', 'Installer', 'Logs', 'Role', 'Version', 'WorkerGroup']);
  const role = resources.Role.Properties;
  const reviewed = baseLedgerRolePolicy('installer', 'db-ABCDEFGHIJK');
  assert.deepEqual(role.AssumeRolePolicyDocument, reviewed.trust);
  assert.equal(role.RoleName, reviewed.roleArn.split('/').at(-1));
  assert.equal(role.Policies.length, 1);
  assert.equal(role.Policies[0].PolicyName, 'OrioBaseLedgerExactRuntime');
  const policy = role.Policies[0].PolicyDocument;
  assert.equal(policy.Statement[0].Resource['Fn::Sub'], reviewed.dbUserArn.replace('db-ABCDEFGHIJK', '${DatabaseResourceId}'));
  policy.Statement[0].Resource = reviewed.dbUserArn;
  assert.deepEqual(policy, reviewed.permissions);
  assert.equal(resources.Installer.Properties.ReservedConcurrentExecutions, 0);
  assert.deepEqual(resources.Installer.Properties.Code.S3ObjectVersion, { Ref: 'ArtifactVersion' });
  assert.deepEqual(resources.Version.Properties.CodeSha256, { Ref: 'CodeSha256' });
  assert.match(resources.Version.Properties.Description['Fn::Sub'], /\$\{AuthorizationDigest\}/);
  assert.deepEqual(resources.WorkerGroup.Properties.SecurityGroupEgress, [{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432,
    DestinationSecurityGroupId: { Ref: 'DatabaseGroup' } }]);
});
