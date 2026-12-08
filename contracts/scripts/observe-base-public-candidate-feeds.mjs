import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Interface,keccak256} from 'ethers';
import {HttpsReserveReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainHash,chainObject,chainQuantity,requireChainSources} from '../../services/control-foundation/src/chain-evidence.ts';

const contracts=Object.freeze({
 usdc:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
 aggregator:'0x7e860098f58bbfc8648a4311b374b1d669a2bc6b',
 pyth:'0x8250f4af4b972684f7b336503e2d6dfedeb1487a',
 sequencer:'0xbcf85224fc0756b9fa45aa7892530b47e10b6433',
});
const feed='0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a';
const abi=new Interface(['function decimals() view returns(uint8)',
 'function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)',
 'function getPriceUnsafe(bytes32) view returns((int64 price,uint64 conf,int32 expo,uint256 publishTime))']);
const providers=Object.freeze([
 {sourceId:'base-official',endpoint:'https://mainnet.base.org'},
 {sourceId:'publicnode',endpoint:'https://base-rpc.publicnode.com'},
]);
const quantity=n=>'0x'+n.toString(16);
const maxAge=300n;
const maxCheckpointAge=3600n;

function checkpoint(result){
 const b=chainObject(result);
 return {number:chainQuantity(b.number),hash:chainHash(b.hash),timestamp:chainQuantity(b.timestamp)};
}

export async function readPublicBaseCheckpoint(first,second,now){
 requireChainSources(first,second);
 assert(Number.isSafeInteger(now)&&now>0,'Invalid observation time');
 const epoch=BigInt(now);
 const sources=[first,second];
 const heads=await Promise.all(sources.map(async source=>{
  assert.equal(chainQuantity(await source.request('eth_chainId',[])),8453n,'Wrong chain');
  const head=checkpoint(await source.request('eth_getBlockByNumber',['finalized',false]));
  assert(head.number>0n&&head.timestamp>0n&&head.timestamp<=epoch,'Invalid finalized head');
  return head;
 }));
 const height=heads[0].number<heads[1].number?heads[0].number:heads[1].number;
 const tag=quantity(height);
 const anchors=await Promise.all(sources.map(source=>source.request('eth_getBlockByNumber',[tag,false]).then(checkpoint)));
 assert(anchors.every((b,i)=>b.number===height&&b.hash===anchors[0].hash&&b.timestamp===anchors[0].timestamp&&
  b.timestamp<=heads[i].timestamp&&(height!==heads[i].number||heads[i].hash===b.hash)),
  'Finalized anchors disagree or were not verified');
 const block=anchors[0], checkpointAge=epoch-block.timestamp;
 assert(block.timestamp>0n&&checkpointAge>=0n&&checkpointAge<=maxCheckpointAge,'Finalized checkpoint is too old or invalid');
 return {block,checkpointAge};
}

/** Candidate health only. These fixed public calls are not a provider admission,
 * the deployed ORIO oracle, signed Streams, or authenticated Hermes evidence. */
export async function observeBasePublicCandidateFeeds(first,second,now=Math.floor(Date.now()/1000)){
 const sources=[first,second];
 const {block,checkpointAge}=await readPublicBaseCheckpoint(first,second,now);
 const height=block.number, tag=quantity(height);
 const pin={blockHash:block.hash,requireCanonical:true};
 const results=await Promise.all(sources.map(async source=>{
  const call=async(to,method,args=[])=>{
   const data=abi.encodeFunctionData(method,args);
   const raw=await source.request('eth_call',[{to,data},pin]);
   assert(typeof raw==='string'&&/^0x(?:[a-f0-9]{64})+(?![\s\S])/.test(raw),'Malformed candidate ABI result');
   const values=abi.decodeFunctionResult(method,raw);
   assert.equal(abi.encodeFunctionResult(method,values),raw,'Noncanonical candidate ABI result');
   return values;
  };
  const [usdc,precision,link,pyth,seq,code]=await Promise.all([
   call(contracts.usdc,'decimals'),call(contracts.aggregator,'decimals'),call(contracts.aggregator,'latestRoundData'),
   call(contracts.pyth,'getPriceUnsafe',[feed]),call(contracts.sequencer,'latestRoundData'),
   Promise.all(Object.entries(contracts).map(async ([kind,address])=>{
    const raw=await source.request('eth_getCode',[address,pin]);
    assert(typeof raw==='string'&&/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(raw),'Missing candidate bytecode');
    return [kind,keccak256(raw)];
   })),
  ]);
  const after=checkpoint(await source.request('eth_getBlockByNumber',[tag,false]));
  assert.deepEqual(after,block,'Finalized checkpoint changed during read');
  const [p]=pyth;
  const validRound=r=>r[0]>0n&&r[4]>=r[0]&&r[2]>0n&&r[3]>=r[2]&&r[3]<=block.timestamp;
  assert(usdc[0]===6n&&precision[0]<=18n&&validRound(link)&&link[1]>0n&&validRound(seq)&&
   (seq[1]===0n||seq[1]===1n)&&p.price>0n&&p.expo>=-18n&&p.expo<=0n&&p.publishTime>0n&&p.publishTime<=block.timestamp,
   'Malformed candidate price, precision, timestamp or round');
  return {
   nativeUsdcDecimals:Number(usdc[0]), runtimeCodeHashes:Object.fromEntries(code),
   aggregator:{price:String(link[1]),decimals:Number(precision[0]),ageSeconds:Number(block.timestamp-link[3])},
   pythCore:{price:String(p.price),confidence:String(p.conf),exponent:Number(p.expo),ageSeconds:Number(block.timestamp-p.publishTime)},
   sequencer:{status:seq[1]===0n?'UP':'DOWN',statusAgeSeconds:Number(block.timestamp-seq[2])},
  };
 }));
 assert.deepEqual(results[0],results[1],'Public candidate responses differed');
 const observation=results[0];
 return {
  status:'READ_ONLY_PUBLIC_CANDIDATE_OBSERVATION',chainId:8453,sources:sources.map(s=>s.sourceId),
  observedAtUtc:new Date(now*1000).toISOString(),block:{number:String(height),hash:block.hash,timestamp:String(block.timestamp),
   ageSeconds:Number(checkpointAge)},candidateAddresses:contracts,pythFeedId:feed,
  observation,priceAgeLimitSeconds:Number(maxAge),
  passesAgeCheck:{aggregator:observation.aggregator.ageSeconds<=maxAge,pythCore:observation.pythCore.ageSeconds<=maxAge},
  signedDeliveryVerified:false,productionFeedAdmitted:false,financialExecutionEnabledByObservation:false,
 };
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  assert(process.argv.length===3&&process.argv[2].endsWith('.json'),'Provide a new local JSON report path');
  const report=await observeBasePublicCandidateFeeds(...providers.map(config=>new HttpsReserveReader(config)));
  await writeFile(process.argv[2],JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({status:report.status,block:report.block.number,passesAgeCheck:report.passesAgeCheck}));
 }catch(error){
  console.error(error instanceof Error?error.message:'Candidate feed observation failed');
  process.exitCode=1;
 }
}
