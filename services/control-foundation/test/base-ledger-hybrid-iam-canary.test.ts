import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHybridIamCanaryHandler, hybridIamCanaryTarget } from '../src/base-ledger-hybrid-iam-canary.ts';

const env = {
  AWS_REGION: 'us-east-1',
  AWS_LAMBDA_FUNCTION_NAME: 'orio-base-ledger-pq-iam-1234abcd',
  AWS_LAMBDA_FUNCTION_VERSION: '1',
  ORIO_DATABASE_HOST: 'orio-base-ledger-pq-iam-1234abcd.fixture.us-east-1.rds.amazonaws.com',
};
const good = { version: '180007', protocol: 'TLSv1.3', read_only: true, scoped: true };
const event = { action: 'verify-hybrid-iam-session' };

test('hybrid IAM canary configuration binds the direct endpoint of the same disposable run', () => {
  const { arn } = hybridIamCanaryTarget(env);
  assert.equal(arn, 'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-pq-iam-1234abcd:1');
  for (const fields of [
    { ORIO_DATABASE_HOST: 'orio-base-ledger-prod.fixture.us-east-1.rds.amazonaws.com' },
    { ORIO_DATABASE_HOST: 'orio-base-ledger-pq-iam-1234abce.fixture.us-east-1.rds.amazonaws.com' },
    { AWS_LAMBDA_FUNCTION_VERSION: '$LATEST' }, { PGPASSWORD: 'local-test-value' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  ]) assert.throws(() => hybridIamCanaryTarget({ ...env, ...fields }), /isolated hybrid IAM canary target/);
});

test('hybrid IAM canary accepts only the exact read-only session and the bound numbered invocation', async () => {
  const { arn } = hybridIamCanaryTarget(env);
  const context = { invokedFunctionArn: arn };
  let calls = 0;
  const handler = createHybridIamCanaryHandler(arn, async () => { calls++; return good; });
  const rejection = { ok: false, error: 'HYBRID_IAM_PROBE_REJECTED' };
  assert.deepEqual(await handler({ ...event, host: 'outside-the-canary' }, context), rejection);
  assert.deepEqual(await handler(event, { invokedFunctionArn: arn.replace(/:1$/, ':2') }), rejection);
  assert.equal(calls, 0);
  assert.deepEqual(await handler(event, context), {
    ok: true, databaseVersion: '18.7', protocol: 'TLSv1.3', keyExchange: 'X25519MLKEM768',
    readOnly: true, financialExecutionEnabled: false,
  });
  const failure = { ok: false, error: 'HYBRID_IAM_PROBE_FAILED' };
  for (const bad of [{ version: '170012' }, { protocol: 'TLSv1.2' },
    { read_only: false }, { scoped: false }]) {
    assert.deepEqual(await createHybridIamCanaryHandler(arn, async () => ({ ...good, ...bad }))(event, context), failure);
  }
  const failed = createHybridIamCanaryHandler(arn, async () => { throw Error('private connection failure details'); });
  assert.deepEqual(await failed(event, context), failure);
});
