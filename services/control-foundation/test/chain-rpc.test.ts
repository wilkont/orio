import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseNativeUsdc, circleImplementationSlot, HttpsBaseDeploymentBalanceReader, HttpsBaseLaunchReader,
 HttpsBaseWalletEnrollmentSimulationReader, HttpsChainReader, HttpsReserveReader } from '../src/chain-rpc.ts';

test('wallet enrollment simulation sends only the bound zero-value guarded call',async()=>{
 const address=(digit:string)=>'0x'+digit.repeat(40);
 const relayer=address('2'),factory=address('5'),blockHash='0x'+'a'.repeat(64),gasLimit='8000000';
 const data='0xbead0e44'+[BigInt(address('1')),224n,2n,172800n,3n,1770000000n,BigInt(relayer),2n,
  BigInt(address('3')),BigInt(address('4'))].map(value=>value.toString(16).padStart(64,'0')).join('');
 const call={from:relayer,to:factory,data,gas:'0x'+BigInt(gasLimit).toString(16),value:'0x0' as const};
 const config={sourceId:'enrollment-rpc',endpoint:'https://rpc.example.invalid'};
 const result='0x'+address('6').slice(2).padStart(64,'0');
 let calls=0;
 const reader=new HttpsBaseWalletEnrollmentSimulationReader(config,{relayer,factory,callData:data,gasLimit},async (_url,init)=>{
  calls++;
  assert.deepEqual(JSON.parse(String(init?.body)),{jsonrpc:'2.0',id:1,method:'eth_call',params:[call,{blockHash,requireCanonical:true}]});
  return Response.json({jsonrpc:'2.0',id:1,result});
 });
 assert.equal(await reader.simulate(call,blockHash),result);
 assert.throws(()=>reader.simulate({...call,from:address('9')},blockHash),/differs from the bound scope/);
 assert.throws(()=>reader.simulate({...call,gas:'0x5208'},blockHash),/differs from the bound scope/);
 assert.throws(()=>new HttpsBaseWalletEnrollmentSimulationReader(config,{relayer:address('9'),factory,callData:data,gasLimit}),/match its relayer/);
 await assert.rejects(reader.simulate(call,'latest'),/Unsupported/);
 assert.equal(calls,1);
});

test('deployment funding reader permits only the exact sender at a canonical block',async()=>{
 const sender='0x'+'1'.repeat(40),pin={blockHash:'0x'+'a'.repeat(64),requireCanonical:true};
 let calls=0;
 const reader=new HttpsBaseDeploymentBalanceReader({sourceId:'read-only',endpoint:'https://rpc.example.invalid'},sender,async (_url,init)=>{
  calls++;
  assert.deepEqual(JSON.parse(String(init?.body)),{jsonrpc:'2.0',id:1,method:'eth_getBalance',params:[sender,pin]});
  return Response.json({jsonrpc:'2.0',id:1,result:'0x1'});
 });
 assert.equal(await reader.request('eth_getBalance',[sender,pin]),'0x1');
 await assert.rejects(reader.request('eth_getBalance',[sender,'pending']),/Unsupported/);
 await assert.rejects(reader.request('eth_getBalance',['0x'+'2'.repeat(40),pin]),/Unsupported/);
 assert.equal(calls,1);
});

test('launch storage RPC reads only the canonical native USDC implementation slot',async()=>{
 const pin={blockHash:'0x'+'c'.repeat(64),requireCanonical:true};
 let requests=0;
 const launch=new HttpsBaseLaunchReader({sourceId:'read-only',endpoint:'https://rpc.example.invalid'},async (_url,init)=>{
  requests++;
  assert.deepEqual(JSON.parse(String(init?.body)).params,[baseNativeUsdc,circleImplementationSlot,pin]);
  return Response.json({jsonrpc:'2.0',id:1,result:'0x'+'d'.repeat(64)});
 });
 await launch.request('eth_getStorageAt',[baseNativeUsdc,circleImplementationSlot,pin]);
 await assert.rejects(launch.request('eth_getStorageAt',[baseNativeUsdc,circleImplementationSlot,'latest']),/Unsupported/);
 await assert.rejects(launch.request('eth_getStorageAt',[baseNativeUsdc,'0x'+'0'.repeat(64),pin]),/Unsupported/);
 await assert.rejects(launch.request('eth_getStorageAt',['0x'+'a'.repeat(40),circleImplementationSlot,pin]),/Unsupported/);
 assert.equal(requests,1);
});

test('issuance opening operation hash admits only canonical bytes and nonzero commitments',async()=>{
 const word=(n:bigint)=>n.toString(16).padStart(64,'0');
 const to='0x'+'b'.repeat(40),pin={blockHash:'0x'+'c'.repeat(64),requireCanonical:true};
 const build=(approval:string,evidence:string,expiresAt:bigint)=>'0x8065657f'+word(5n)+word(0n)+word(160n)+word(0n)+word(42n)+word(100n)+
  ('0174d2af'+approval+evidence+word(expiresAt)).padEnd(256,'0');
 const approval='1'.repeat(64),evidence='2'.repeat(64),valid=build(approval,evidence,300n),operationId='0x'+'3'.repeat(64);
 let requests=0;
 const launch=new HttpsBaseLaunchReader({sourceId:'read-only',endpoint:'https://rpc.example.invalid'},async (_url,init)=>{
  requests++;
  assert.deepEqual(JSON.parse(String(init?.body)).params,[{to,data:valid},pin]);
  return Response.json({jsonrpc:'2.0',id:1,result:operationId});
 });
 assert.equal(await launch.request('eth_call',[{to,data:valid},pin]),operationId);
 for(const data of [build(approval,word(0n),300n),build(word(0n),evidence,300n),build(approval,evidence,1n<<48n),
  valid.replace('0174d2af','49185194'),valid.slice(0,-1)+'1'])
  await assert.rejects(launch.request('eth_call',[{to,data},pin]),/Unsupported/);
 assert.equal(requests,1);
});

test('launch transport adds only the canonical hash read for the exact activation envelope',async()=>{
 const word=(n:bigint)=>n.toString(16).padStart(64,'0');
 const to='0x'+'b'.repeat(40),pin={blockHash:'0x'+'c'.repeat(64),requireCanonical:true};
 const payload='49185194'+'a'.repeat(64)+word(0x12345678abcdn);
 const hashRead='0x8065657f'+word(5n)+word(0n)+word(160n)+word(0n)+word(42n)+word(68n)+payload.padEnd(192,'0');
 const operationId='0x'+'d'.repeat(64);
 const config={sourceId:'read-only',endpoint:'https://rpc.example.invalid'};
 let requests=0;
 const fetcher:typeof fetch=async (_url,init)=>{
  requests++;
  assert.deepEqual(JSON.parse(String(init?.body)).params,[{to,data:hashRead},pin]);
  return Response.json({jsonrpc:'2.0',id:1,result:operationId});
 };
 const launch=new HttpsBaseLaunchReader(config,fetcher);
 assert.equal(await launch.request('eth_call',[{to,data:hashRead},pin]),operationId);
 for(const data of [
  hashRead.replace('0x8065657f','0x01d5062a'),hashRead.replace('49185194','134008d3'),
  hashRead.slice(0,-1)+'1',hashRead.replace(word(160n),word(192n)),
  hashRead.replace(word(0x12345678abcdn),word(1n<<48n)),
  hashRead.slice(0,74)+word(1n)+hashRead.slice(138),
 ])await assert.rejects(launch.request('eth_call',[{to,data},pin]),/Unsupported/);
 await assert.rejects(launch.request('eth_call',[{to,data:hashRead,from:to},pin]),/Unsupported/);
 await assert.rejects(launch.request('eth_call',[{to,data:hashRead},'latest']),/Unsupported/);
 await assert.rejects(new HttpsReserveReader(config,fetcher).request('eth_call',[{to,data:hashRead},pin]),/Unsupported/);
 assert.equal(requests,1);
});

test('transport emits only the selected read request with redirect and timeout protection', async () => {
  const client = new HttpsChainReader({
    sourceId: 'independent-provider', endpoint: 'https://rpc.example.invalid/private-api-path',
    headers: { Authorization: 'Bearer synthetic-test-credential' },
  }, async (url, init) => {
    assert.equal(url, 'https://rpc.example.invalid/private-api-path');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)),
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2105' });
  });
  assert.equal(await client.request('eth_chainId', []), '0x2105');
});

test('rejects unsafe endpoints and unrecognized methods before sending any request', async () => {
  for (const endpoint of ['http://rpc.invalid', 'https://user:password@rpc.invalid', 'https://rpc.invalid/#fragment'])
    assert.throws(() => new HttpsChainReader({ sourceId: 'provider', endpoint }));
  let calls = 0;
  const client = new HttpsChainReader({ sourceId: 'provider', endpoint: 'https://rpc.invalid' },
    async () => { calls++; return Response.json({}); });
  for (const [method, params] of [
    ['eth_sendRawTransaction', ['signed-payload']],
    ['eth_getTransactionReceipt', ['wrong-hash']],
    ['eth_getBlockByNumber', ['pending', false]],
    ['eth_getBlockByNumber', ['0x01', false]],
  ] as const) {
    await assert.rejects(client.request(method as Parameters<HttpsChainReader['request']>[0], [...params]));
  }
  assert.equal(calls, 0);
});

test('rejects mismatched envelopes and provider errors without exposing their content', async () => {
  for (const body of [
    { jsonrpc: '2.0', id: 2, result: '0x1' },
    { jsonrpc: '2.0', id: 1, error: { message: 'synthetic-sensitive-message' } },
    { jsonrpc: '2.0', id: 1 },
    [{ jsonrpc: '2.0', id: 1, result: '0x1' }],
  ]) {
    const client = new HttpsChainReader({ sourceId: 'provider', endpoint: 'https://rpc.invalid' },
      async () => Response.json(body));
    await assert.rejects(client.request('eth_chainId', []), { message: 'Chain RPC request failed' });
  }
});

test('bounds response size and replaces network exceptions with a credential-safe error', async () => {
  const configuration = { sourceId: 'provider', endpoint: 'https://rpc.invalid/private-credential' };
  for (const implementation of [
    async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    async () => { throw new Error('private-credential'); },
    async () => new Response('provider-details', { status: 500 }),
    async () => new Response('{malformed:json'),
  ]) {
    const client = new HttpsChainReader(configuration, implementation);
    await assert.rejects(client.request('eth_chainId', []), { message: 'Chain RPC request failed' });
  }
});

test('malformed credential headers are rejected without disclosing their contents', () => {
  assert.throws(() => new HttpsChainReader({
    sourceId: 'provider', endpoint: 'https://rpc.invalid',
    headers: { Authorization: 'Bearer synthetic-private-value\r\nInjected: true'.replaceAll('\\r\\n', '\r\n') },
  }), { message: 'Invalid chain RPC headers' });
});
