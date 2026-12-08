import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyRuntimeContractEvidence } from '../src/runtime-contract-evidence.ts';
import type { ReserveReader } from '../src/chain-rpc.ts';

const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const blockHash='0x'+'a'.repeat(64), address='0x'+'1'.repeat(40), now=5000;
const contracts=[{role:'controller',address,runtimeSha256:digest(Buffer.from('6000','hex'))}];
const config=(items=contracts)=>Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:items}));
const rpc=(sourceId:string, head=50, variant?:'chain'|'block'|'head'|'time'|'code'|'empty'):ReserveReader=>({sourceId,
  async request(method,params) {
    if (method==='eth_chainId') return variant==='chain'?'0x14a34':'0x2105';
    if (method==='eth_getBlockByNumber') {
      const finalized=params[0]==='finalized';
      return {number:finalized?'0x'+head.toString(16):'0x32',
        hash: variant==='block' || (variant==='head'&&finalized)?'0x'+'b'.repeat(64):blockHash,
        timestamp:variant==='time'?'0x100':'0x1200'};
    }
    assert.equal(method,'eth_getCode');
    assert.deepEqual(params,[address,{blockHash,requireCanonical:true}]);
    return variant==='code'?'0x6001':variant==='empty'?'0x':'0x6000';
  },
});
const verify=(a=rpc('first'),b=rpc('second',51),manifest=config(),hash=digest(manifest),at=now)=>
  verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:hash},manifest,a,b,at);

test('binds raw manifest bytes and confirms listed runtimes at the shared lower finalized height',async()=>{
  const proof=await verify();
  assert.equal(proof.status,'VERIFIED_LISTED_RUNTIME_ONLY');
  assert.equal(proof.blockNumber,'50');
  assert.deepEqual(proof.contracts,contracts);
  await assert.rejects(verify(undefined,undefined,Buffer.concat([config(),Buffer.from('\n')]),digest(config())),/unbound/);
});
test('fails closed on mismatched identity, finality, runtime, time, and duplicate entries',async()=>{
  for (const variant of ['chain','block','head','time','code','empty'] as const)
    await assert.rejects(verify(rpc('first',50,variant)));
  await assert.rejects(verify(rpc('same'),rpc('same')),/Distinct/);
  await assert.rejects(verify(undefined,undefined,config([...contracts,...contracts])),/duplicate/);
  await assert.rejects(verify(undefined,undefined,undefined,undefined,9000),/stale/);
  await assert.rejects(verify(undefined,undefined,undefined,undefined,4000),/future/);
});
