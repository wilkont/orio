import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { baseRpcGatewayReader, createBaseRpcGateway } from '../src/base-rpc-gateway.ts';

const settings = { ORIO_RPC_UPSTREAM_HOST: 'provider.example.com',
  ORIO_RPC_UPSTREAM_URL: 'https://provider.example.com/v2/private-path-fixture', ORIO_RPC_UPSTREAM_BEARER: 'private-bearer-fixture' };
const payload = (method: string, params: unknown[] = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

test('gateway forwards only validated reads to its pinned provider, with provider secrets kept server-side', async t => {
  const outbound: { url: string; init: RequestInit | undefined }[] = [];
  let chain = '0x2105';
  const read = baseRpcGatewayReader(settings, async (url, init) => {
    outbound.push({ url: String(url), init });
    const method = JSON.parse(String(init?.body)).method;
    if (method === 'eth_getBlockByNumber')
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 500, message: 'private-path-fixture' } });
    return Response.json({ jsonrpc: '2.0', id: 1, result: method === 'eth_getLogs' ? [] : chain });
  });
  const server = createBaseRpcGateway(read).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: string, path = '/') => fetch(base + path, { method: 'POST', body,
    headers: { 'Content-Type': 'application/json', Authorization: 'incoming-header-must-not-pass' } });
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
  assert.equal((await post(payload('eth_chainId'), '/other')).status, 404);
  assert.equal((await post(payload('eth_sendRawTransaction', ['0x1234']))).status, 502);
  assert.equal((await post(payload('eth_getBlockByNumber', ['latest', false]))).status, 502);
  assert.equal((await post(payload('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2000' }]))).status, 502);
  assert.equal((await post(JSON.stringify([JSON.parse(payload('eth_chainId'))]))).status, 400);
  assert.equal((await post(' '.repeat(8193) + payload('eth_chainId'))).status, 400);
  assert.equal(outbound.length, 0);
  assert.deepEqual(await (await post(payload('eth_chainId'))).json(), { jsonrpc: '2.0', id: 1, result: '0x2105' });
  const sent = outbound.at(0);
  assert(sent);
  assert.equal(sent.url, settings.ORIO_RPC_UPSTREAM_URL);
  assert.equal(new Headers(sent.init?.headers).get('authorization'), 'Bearer private-bearer-fixture');
  assert.equal(sent.init?.redirect, 'error');
  const addresses = ['a', 'b', 'c'].map(n => '0x' + n.repeat(40));
  const topics = ['a', 'b', 'c'].map(n => '0x' + n.repeat(64));
  const logs = await post(payload('eth_getLogs', [{ address: addresses, topics: [topics], fromBlock: '0x1', toBlock: '0xc8' }]));
  assert.deepEqual(await logs.json(), { jsonrpc: '2.0', id: 1, result: [] });
  const failure = await post(payload('eth_getBlockByNumber', ['finalized', false]));
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), { ok: false });
  chain = '0x14a34';
  assert.equal((await post(payload('eth_chainId'))).status, 502);
});

test('gateway rejects endpoint substitution, URL credentials, and disabled TLS before startup', () => {
  for (const ORIO_RPC_UPSTREAM_URL of ['https://other.example.com/', 'http://provider.example.com/',
    'https://name:secret@provider.example.com/', 'https://provider.example.com:8443/',
    'https://provider.example.com/?query-secret=value', 'https://provider.example.com/#fragment'])
    assert.throws(() => baseRpcGatewayReader({ ...settings, ORIO_RPC_UPSTREAM_URL }), /Invalid Base RPC gateway configuration/);
  assert.throws(() => baseRpcGatewayReader({ ...settings, NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /Invalid Base RPC gateway configuration/);
});
