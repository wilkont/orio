/** Read-only check of two locally running gateway containers against public Base mainnet data. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const [firstPort, secondPort, report] = process.argv.slice(2);
const port = /^(?:[1-9][0-9]{0,4})(?![\s\S])/;
assert(process.argv.length === 5 && report?.endsWith('.json') && port.test(firstPort) && port.test(secondPort) &&
  Number(firstPort) <= 65535 && Number(secondPort) <= 65535 && firstPort !== secondPort, 'Expected two distinct loopback ports and a new JSON report path');

const gateways = [firstPort, secondPort].map(p => `http://127.0.0.1:${p}/`);
const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const contracts = [usdc, '0x4337084d9e255ff0702461cf8895ce9e3b5ff108', '0xbcf85224fc0756b9fa45aa7892530b47e10b6433'];
const topics = ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '1'.repeat(64), '0x' + '2'.repeat(64)];

async function request(gateway, method, params, status = 200) {
  const response = await fetch(gateway, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5500),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  assert.equal(response.status, status, `${method} returned unexpected status for ${gateway}`);
  const body = await response.json();
  if (status !== 200) {
    assert.deepEqual(body, { ok: false });
    return;
  }
  assert(body?.jsonrpc === '2.0' && body.id === 1 && Object.hasOwn(body, 'result'));
  return body.result;
}

const both = (method, params, status) => Promise.all(gateways.map(gateway => request(gateway, method, params, status)));
assert.deepEqual(await both('eth_chainId', []), ['0x2105', '0x2105']);
const finalized = await both('eth_getBlockByNumber', ['finalized', false]);
const blockNumber = finalized.map(block => BigInt(block.number)).reduce((a, b) => a < b ? a : b);
const quantity = number => `0x${number.toString(16)}`;
const [left, right] = await both('eth_getBlockByNumber', [quantity(blockNumber), false]);
assert.match(left.hash, /^0x[a-f0-9]{64}$/);
assert.equal(left.hash, right.hash);
const pinned = { blockHash: left.hash, requireCanonical: true };
const code = await both('eth_getCode', [usdc, pinned]);
assert.match(code[0], /^0x(?:[a-f0-9]{2})+$/);
assert.equal(code[0], code[1]);
assert.deepEqual(await both('eth_call', [{ to: usdc, data: '0x313ce567' }, pinned]), Array(2).fill('0x' + '6'.padStart(64, '0')));

const fromBlock = quantity(blockNumber - 1n);
const [firstLogs, secondLogs] = await both('eth_getLogs', [{ fromBlock, toBlock: quantity(blockNumber), address: contracts, topics: [topics] }]);
const normalize = logs => logs.map(log => [log.blockHash, log.logIndex, log.transactionHash, log.address, log.topics, log.data, log.removed]);
assert(firstLogs.length > 0);
assert.deepEqual(normalize(firstLogs), normalize(secondLogs));
const sampledLog = firstLogs.find(log => log.address === usdc && log.removed === false);
assert(sampledLog);
const receipts = await both('eth_getTransactionReceipt', [sampledLog.transactionHash]);
for (const receipt of receipts) {
  assert.equal(receipt.blockHash, sampledLog.blockHash);
  assert.equal(receipt.status, '0x1');
  assert(receipt.logs.some(log => log.logIndex === sampledLog.logIndex && log.address === sampledLog.address));
}
await both('eth_getBlockByNumber', ['latest', false], 502);
await both('eth_sendRawTransaction', [], 502);
await writeFile(report, JSON.stringify({ status: 'PUBLIC_BASE_MAINNET_GATEWAYS_MATCHED', observedAt: new Date().toISOString(),
  chainId: '8453', commonFinalizedBlock: blockNumber.toString(), commonFinalizedHash: left.hash, nativeUsdcDecimals: 6,
  nativeUsdcRuntimeSha256: createHash('sha256').update(Buffer.from(code[0].slice(2), 'hex')).digest('hex'),
  matchingPublicEventCount: firstLogs.length, sampledReceiptMatched: true, rejectedLatestAndWriteMethods: true,
  awsRoutingVerified: false, commercialProvidersAdmitted: false, settlementPosted: false, financialExecutionEnabled: false }, null, 2) + '\n',
{ flag: 'wx' });
