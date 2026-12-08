import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBaseLedgerWriterHandler } from '../src/base-ledger-writer-runtime.ts';
import { HttpsBaseLedgerWriterReader } from '../src/chain-rpc.ts';

const versionArn = 'arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-prod:4';
const action = { action: 'import-finalized-base-step' };
const context = { invokedFunctionArn: versionArn, getRemainingTimeInMillis: () => 120_000 };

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
