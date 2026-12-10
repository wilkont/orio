import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { baseRpcGatewayReader, createBaseRpcGateway } from '../src/base-rpc-gateway.ts';
import { baseWalletEntryPoint } from '../src/chain-rpc.ts';
import { userOperationEventTopic } from '../src/base-entry-point-event.ts';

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

test('opt-in wallet history permits one nonzero UserOperation hash over at most 200 blocks',async t=>{
 const calls:unknown[]=[];
 const transport:typeof fetch=async(_url,init)=>{
  calls.push(JSON.parse(String(init?.body)));
  return Response.json({jsonrpc:'2.0',id:1,result:[]});
 };
 const exact={address:baseWalletEntryPoint,fromBlock:'0xa',toBlock:'0xd1',
  topics:[userOperationEventTopic,'0x'+'1'.repeat(64)]};
 await assert.rejects(baseRpcGatewayReader(settings,transport).request('eth_getLogs',[exact]),/Unsupported/);
 const server=createBaseRpcGateway(baseRpcGatewayReader({...settings,ORIO_RPC_WALLET_HISTORY:'enabled'},transport)).listen(0,'127.0.0.1');
 t.after(()=>server.close());
 await once(server,'listening');
 const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
 const rpc=(method:string,params:unknown[])=>fetch(url,{method:'POST',body:payload(method,params),
  headers:{'Content-Type':'application/json'}});
 for(const filter of [{...exact,toBlock:'0xd2'},{...exact,toBlock:'0x9'},{...exact,fromBlock:'0x0'},
  {...exact,fromBlock:'0x0a'},{...exact,fromBlock:'latest'},{...exact,topics:[userOperationEventTopic]},
  {...exact,topics:[userOperationEventTopic,'0x'+'0'.repeat(64)]},{...exact,topics:[userOperationEventTopic,null]},
  {...exact,topics:['0x'+'2'.repeat(64),exact.topics[1]]},{...exact,topics:[userOperationEventTopic,[exact.topics[1]]]},
  {...exact,address:'0x'+'2'.repeat(40)},{...exact,blockHash:'0x'+'3'.repeat(64)}])
  assert.equal((await rpc('eth_getLogs',[filter])).status,502);
 assert.equal((await rpc('eth_getLogs',[exact,{}])).status,502);
 assert.equal((await rpc('eth_sendUserOperation',[])).status,502);
 assert.equal(calls.length,0);
 const result=await rpc('eth_getLogs',[exact]);
 assert.equal(result.status,200);
 assert.deepEqual(await result.json(),{jsonrpc:'2.0',id:1,result:[]});
 assert.deepEqual(calls,[JSON.parse(payload('eth_getLogs',[exact]))]);
});
