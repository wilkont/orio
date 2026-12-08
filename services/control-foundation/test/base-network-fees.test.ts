import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBaseFeeTerms,observeBaseFeeOracle } from '../src/base-network-fees.ts';
import { HttpsBaseFeeReader,HttpsBaseSettlementReader } from '../src/chain-rpc.ts';
import type { ReserveReader } from '../src/chain-rpc.ts';

const now=1700000100, oracle='0x420000000000000000000000000000000000000f';
const hex=(n:number)=>'0x'+n.toString(16),word=(n:number)=>n.toString(16).padStart(64,'0');
const hash='0x'+'b'.repeat(64);
const provider=(sourceId:string,change?:'chain'|'fee'|'anchor'):ReserveReader=>({sourceId,async request(method,params){
 if(method==='eth_chainId')return change==='chain'?'0x14a34':'0x2105';
 if(method==='eth_getBlockByNumber')return {number:'0x14',timestamp:hex(now-10),baseFeePerGas:hex(100),hash:
  change==='anchor'&&params[0]!=='latest'?'0x'+'c'.repeat(64):hash};
 assert.deepEqual(params[1],{blockHash:hash,requireCanonical:true});
 const input=params[0] as {to:string;data:string};assert.equal(input.to,oracle);
 if(input.data==='0xf1c7a58b'+word(512))return '0x'+word(change==='fee'?200001:200000);
 assert.equal(input.data,'0x275aedd2'+word(1500000));
 return '0x'+word(1000);
}});
const read=(first=provider('one'),second=provider('two'),at=now)=>observeBaseFeeOracle(first,second,'512','1500000',()=>at);
const policy={bundleOperationCount:1,executionGasLimit:'1000000',preVerificationGas:'50000',maxFeePerGasWei:'200',
 maxPriorityFeePerGasWei:'25',policyDigest:'1'.repeat(64),coverageDigest:'2'.repeat(64),bufferBps:15000};

test('reads one fresh common Base checkpoint, rejects chain mismatch, price disagreement and stale anchors',async()=>{
 const observation=await read();assert.equal(observation.status,'UNFINALIZED_PRICE_ESTIMATE_ONLY');
 assert.equal(observation.blockHash,hash);assert.equal(observation.l1FeeWei,'200000');
 await assert.rejects(read(undefined,provider('two','chain')),/chain mismatch/);
 await assert.rejects(read(undefined,provider('two','fee')),/disagree/);
 await assert.rejects(read(undefined,provider('two','anchor')),/anchor changed/);
 await assert.rejects(read(undefined,undefined,now+51),/stale/);
});
test('adds separate fees once, or proves embedded coverage and adds zero',async()=>{
 const observation=await read();
 const separate=applyBaseFeeTerms(observation,{...policy,attribution:{mode:'SEPARATE'}},now);
 assert.deepEqual([separate.l1DataFeeCapWei,separate.otherNetworkFeeCapWei,separate.estimatedNetworkCapWei],['300000','1500','200301500']);
 const attribution={mode:'ENTRYPOINT_INCLUSIVE' as const,includedL1Wei:'300000',includedOperatorWei:'1500'};
 const included=applyBaseFeeTerms(observation,{...policy,attribution},now);
 assert.deepEqual([included.l1DataFeeCapWei,included.otherNetworkFeeCapWei,included.estimatedNetworkCapWei],['0','0','200000000']);
 assert.notEqual(included.basisDigest,separate.basisDigest);
 assert.throws(()=>applyBaseFeeTerms(observation,{...policy,attribution:{...attribution,includedL1Wei:'299999'}},now),/embedded/);
 assert.throws(()=>applyBaseFeeTerms(observation,{...policy,attribution:{...attribution,includedL1Wei:'10000001'}},now),/embedded/);
 assert.throws(()=>applyBaseFeeTerms(observation,{...policy,bundleOperationCount:2,attribution:{mode:'SEPARATE'}},now),/evidence/);
 assert.throws(()=>applyBaseFeeTerms(observation,{...policy,maxFeePerGasWei:'124',attribution:{mode:'SEPARATE'}},now),/evidence/);
});
test('latest pricing is not enabled for settlement and pricing transport cannot send or call another contract',async()=>{
 const fetcher=async()=>Response.json({jsonrpc:'2.0',id:1,result:'0x1'});
 const c={sourceId:'fee',endpoint:'https://rpc.example.invalid'};
 const fee=new HttpsBaseFeeReader(c,fetcher),settlement=new HttpsBaseSettlementReader(c,fetcher);
 await fee.request('eth_getBlockByNumber',['latest',false]);
 await assert.rejects(settlement.request('eth_getBlockByNumber',['latest',false]),/Unsupported/);
 await assert.rejects(fee.request('eth_sendRawTransaction' as never,['0x00']),/Unsupported/);
 await assert.rejects(fee.request('eth_call',[{to:'0x'+'0'.repeat(40),data:'0xf1c7a58b'+word(512)},{blockHash:hash,requireCanonical:true}]),/Unsupported/);
});
