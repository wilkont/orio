import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder,Interface,id,keccak256 } from 'ethers';
import { createBasePythFeeObserver,prepareBasePythCoreUpdate,prepareBaseStreamsUpdate } from '../sdk/base-reserve-feed-update.mjs';
import { HttpsPythUpdateFeeReader,HttpsReserveReader } from '../../services/control-foundation/src/chain-rpc.ts';

const address=n=>'0x'+n.toString(16).padStart(40,'0'),now=1_800_000_000;
const feed='0x0003'+'a'.repeat(60),pythId=id('admitted synthetic Pyth USDC/USD');
const coder=AbiCoder.defaultAbiCoder();
const types=['bytes32','uint32','uint32','uint192','uint192','uint32','int192','int192','int192'];
const core=new Interface(['function getUpdateFee(bytes[]) view returns (uint256)','function updatePriceFeeds(bytes[]) payable']);
const streams=new Interface(['function submit(bytes)']);
const config={chainId:'8453',adapter:address(1),feedId:feed,billing:'SUBSCRIPTION_ZERO_ONCHAIN_VALUE',lastObservedAt:String(now-20)};
const coreConfig={chainId:'8453',contract:address(2),feedId:pythId,lastObservedAt:String(now-20),precision:8,confidenceLimitPpm:1000,maximumUpdateFeeWei:'9'};
function report(changes={}){
 const fields=[feed,now-12,now-10,99,100,now+20,100000000,99999999,100000001];
 for(const [index,value] of Object.entries(changes))fields[Number(index)]=value;
 return coder.encode(['bytes32[3]','bytes','bytes32[]','bytes32[]','bytes32'],
  [[id('header A'),id('header B'),id('header C')],coder.encode(types,fields),[id('r')],[id('s')],id('v')]);
}
const hermes={parsed:[{id:pythId.slice(2),price:{price:'100000000',conf:'10000',expo:-8,publish_time:now-10}}],
 binary:{encoding:'hex',data:['1234aabb']}};
const fee=(call,options={})=>{
 assert.equal(call.target,coreConfig.contract);
 assert.deepEqual([...core.decodeFunctionData('getUpdateFee',call.data)[0]],['0x1234aabb']);
 return {chainId:'8453',target:call.target,callDigest:keccak256(call.data),blockHash:id('common fee block'),
  blockTimestamp:String(now-5),sources:['one','two'],feeWei:'4',...options};
};

test('Streams v3 carries the complete envelope unchanged and has zero unsigned on-chain value',()=>{
 const prepared=prepareBaseStreamsUpdate(config,report(),now);
 assert.equal(prepared.value,'0');
 assert.equal(prepared.signatureVerified,false);
 assert.deepEqual([...streams.decodeFunctionData('submit',prepared.data)],[report()]);
 assert.throws(()=>prepareBaseStreamsUpdate({...config,billing:'UNAPPROVED'},report(),now),/configuration/);
 for(const changed of [{0:id('wrong feed')},{2:now-302},{2:now+1},{5:now},{7:100000001}])
  assert.throws(()=>prepareBaseStreamsUpdate(config,report(changed),now),/not fresh/);
});
test('single-feed Pyth quote pins binary payload, target, block, both providers and an explicit fee cap',async()=>{
 const prepared=await prepareBasePythCoreUpdate(coreConfig,hermes,fee,now);
 assert.equal(prepared.value,'4');assert.equal(prepared.signatureVerified,false);assert.equal(prepared.submitted,false);
 assert.deepEqual([...core.decodeFunctionData('updatePriceFeeds',prepared.data)[0]],['0x1234aabb']);
 for(const options of [{feeWei:'10'},{blockTimestamp:String(now-61)},{sources:['one','one']},
  {target:address(99)},{callDigest:id('different payload')}])
  await assert.rejects(prepareBasePythCoreUpdate(coreConfig,hermes,c=>fee(c,options),now),/fee quote/);
 const changed=structuredClone(hermes);changed.parsed[0].price.conf='100001';
 await assert.rejects(prepareBasePythCoreUpdate(coreConfig,changed,()=>{throw Error('Do not quote invalid metadata');},now),/confident/);
});

test('Pyth fee transport quotes one canonical bytes payload and cannot simulate or submit update',async()=>{
 const blockHash=id('pyth fee anchor'),calls=[];
 const reader=(name,amount)=>{
  const config={sourceId:name,endpoint:`https://${name}.example.invalid`,target:coreConfig.contract};
  const fetcher=async(_url,request)=>{
   const {method,params}=JSON.parse(String(request.body));calls.push(method);
   const result=method==='eth_chainId'?'0x2105':method==='eth_getBlockByNumber'?
    {number:'0x25',hash:blockHash,timestamp:'0x'+(now-5).toString(16)}:
    ('0x'+BigInt(amount).toString(16).padStart(64,'0'));
   if(method==='eth_call')assert.deepEqual(params,[{to:coreConfig.contract,data:core.encodeFunctionData('getUpdateFee',[['0x1234aabb']])},
     {blockHash,requireCanonical:true}]);
   return Response.json({jsonrpc:'2.0',id:1,result});
  };
  return {pyth:new HttpsPythUpdateFeeReader(config,fetcher),settlement:new HttpsReserveReader(config,fetcher)};
 };
 const a=reader('first',4),b=reader('second',4),other=reader('other',5);
 const valid=createBasePythFeeObserver(coreConfig,a.pyth,b.pyth,()=>now);
 assert.equal((await prepareBasePythCoreUpdate(coreConfig,hermes,valid,now)).feeQuoteBlockHash,blockHash);
 await assert.rejects(prepareBasePythCoreUpdate(coreConfig,hermes,createBasePythFeeObserver(coreConfig,a.pyth,other.pyth,()=>now),now),/disagree/);
 const pin={blockHash,requireCanonical:true},read=core.encodeFunctionData('getUpdateFee',[['0x1234aabb']]);
 await assert.rejects(a.pyth.request('eth_call',[{to:address(99),data:read},pin]),/Unsupported/);
 await assert.rejects(a.pyth.request('eth_call',[{to:coreConfig.contract,data:read+'00'},pin]),/Unsupported/);
 await assert.rejects(a.pyth.request('eth_call',[{to:coreConfig.contract,data:core.encodeFunctionData('updatePriceFeeds',[['0x1234aabb']])},pin]),/Unsupported/);
 await assert.rejects(a.pyth.request('eth_call',[{to:coreConfig.contract,data:read,value:'0x1'},pin]),/Unsupported/);
 await assert.rejects(a.pyth.request('eth_sendRawTransaction',['0x00']),/Unsupported/);
 await assert.rejects(a.settlement.request('eth_call',[{to:coreConfig.contract,data:read},pin]),/Unsupported/);
 assert.ok(calls.includes('eth_call'));
});
