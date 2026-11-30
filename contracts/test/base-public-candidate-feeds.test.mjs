import assert from 'node:assert/strict';
import test from 'node:test';
import {Interface} from 'ethers';
import {observeBasePublicCandidateFeeds} from '../scripts/observe-base-public-candidate-feeds.mjs';

const abi=new Interface(['function decimals() view returns(uint8)',
 'function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)',
 'function getPriceUnsafe(bytes32) view returns((int64 price,uint64 conf,int32 expo,uint256 publishTime))']);
const now=100_000;
const hash='0x'+'a'.repeat(64);
const otherHash='0x'+'b'.repeat(64);
const pin={blockHash:hash,requireCanonical:true};
const height='0x64';
function source(sourceId, options={}){
 let anchors=0;
 const seen=[];
 const block={number:height,hash,timestamp:'0x'+Number(options.timestamp??now-60).toString(16)};
 return {sourceId,seen,async request(method,params){
  seen.push(method);
  if(method==='eth_chainId')return options.chain??'0x2105';
  if(method==='eth_getBlockByNumber'){
   assert.equal(params[1],false);
   if(params[0]==='finalized')return block;
   assert.equal(params[0],height);
   return ++anchors===2&&options.changeAnchor?{...block,hash:otherHash}:block;
  }
  assert.deepEqual(params[1],pin,'All candidate state reads must use the canonical block hash');
  if(method==='eth_getCode')return '0x6000';
  assert.equal(method,'eth_call');
  const [{to,data}]=params;
  const match=abi.getFunction(data.slice(0,10));
  if(options.noncanonical&&match.name==='decimals')return '0x'+'0'.repeat(128);
  if(match.name==='decimals')return abi.encodeFunctionResult(match,[to.startsWith('0x8335')?6:8]);
  if(match.name==='getPriceUnsafe')return abi.encodeFunctionResult(match,[[options.pythPrice??99_990_000,1000,-8,options.publish??now-361]]);
  if(to.startsWith('0xbcf8'))return abi.encodeFunctionResult(match,[1,0,now-5000,now-5000,1]);
  assert(to.startsWith('0x7e86'));
  return abi.encodeFunctionResult(match,[1,99_990_000,now-500,now-360,1]);
 }};
}

test('two matching fixed reads report inclusive age results without admitting providers or financial execution',async()=>{
 const a=source('a'),b=source('b');
 const report=await observeBasePublicCandidateFeeds(a,b,now);
 assert.deepEqual(report.passesAgeCheck,{aggregator:true,pythCore:false});
 assert.equal(report.block.hash,hash);
 assert.equal(report.observation.aggregator.ageSeconds,300);
 assert.equal(report.observation.pythCore.ageSeconds,301);
 assert.equal(report.productionFeedAdmitted,false);
 assert.equal(report.signedDeliveryVerified,false);
 assert.equal(report.financialExecutionEnabledByObservation,false);
 assert.deepEqual(new Set(a.seen),new Set(['eth_chainId','eth_getBlockByNumber','eth_call','eth_getCode']));
});

test('refuses a stale checkpoint or wrong chain before reading state',async()=>{
 const a=source('a',{timestamp:now-3601}),b=source('b',{timestamp:now-3601});
 await assert.rejects(observeBasePublicCandidateFeeds(a,b,now),/checkpoint is too old/);
 assert(!a.seen.includes('eth_call')&&!b.seen.includes('eth_getCode'));
 await assert.rejects(observeBasePublicCandidateFeeds(source('a',{chain:'0x1'}),source('b'),now),/Wrong chain/);
 await assert.rejects(observeBasePublicCandidateFeeds(source('same'),source('same'),now),/Distinct/);
});

test('refuses changed anchors, divergent results, malformed or future observations',async()=>{
 await assert.rejects(observeBasePublicCandidateFeeds(source('a',{changeAnchor:true}),source('b'),now),/changed during read/);
 await assert.rejects(observeBasePublicCandidateFeeds(source('a',{pythPrice:99_999_000}),source('b'),now),/responses differed/);
 await assert.rejects(observeBasePublicCandidateFeeds(source('a',{noncanonical:true}),source('b'),now),/Noncanonical/);
 await assert.rejects(observeBasePublicCandidateFeeds(source('a',{publish:now-1}),source('b'),now),/Malformed candidate price/);
});
