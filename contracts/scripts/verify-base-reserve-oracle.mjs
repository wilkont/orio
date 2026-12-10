import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {id,keccak256} from 'ethers';
import {boundedFile,readBaseDeploymentScope} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {HttpsReserveReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainObject} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';

const selector=sig=>id(sig).slice(0,10);
const word=x=>BigInt(x).toString(16).padStart(64,'0');
const quantity=(x,max,min=0n)=>{
 if(typeof x!=='string'||!/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(x)||BigInt(x)<min||BigInt(x)>max)
  throw Error('Invalid planned oracle parameter');
 return BigInt(x);
};
const hash=x=>{
 if(typeof x!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(x)||BigInt(x)===0n)throw Error('Invalid planned oracle feed identifier');
 return x;
};

/** Verifies the deployed feeds as of the common finalized block, not real-time availability. */
export async function verifyBaseReserveOracle(input){
 const {p,expected,chronicle,firstAdapterRole,firstSourceRole}=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 const params=chainObject(p.oracleParameters),external=chainObject(p.externalDependencies);
 const precisionA=quantity(chronicle?params.chroniclePrecision:params.pythPrecision,18n),precisionB=quantity(params.streamsPrecision,18n);
 const recovery=quantity(params.sequencerRecoverySeconds,(1n<<48n)-1n,1n);
 const feedIds=[hash(chronicle?params.chronicleFeedId:params.pythFeedId),hash(params.streamsFeedId)];
 if(Object.keys(params).length!==6||Object.keys(external).length!==3||![8n,18n].includes(precisionB)||
  !['0003','1003'].includes(feedIds[1].slice(2,6)))throw Error('Invalid exact oracle plan configuration');
 const {first,second}=input,now=input.nowSeconds??Math.floor(Date.now()/1000);
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:input.contractSetDigest},
  input.runtimeManifest,first,second,now);
 const contracts=new Map(runtime.contracts.map(c=>[c.role,c]));
 const expectedCode=new Map(runtime.contracts.map(c=>[c.address,c.runtimeSha256]));
 const role=key=>{
  const a=contracts.get(key);
  if(!a||a.address!==(expected.get(key)??external[key]))throw Error('Oracle runtime role differs from the exact plan: '+key);
  return a.address;
 };
 const oracle=role('reserve-oracle'),guards=['price-feed-first','price-feed-second'].map(role);
 const adapters=[firstAdapterRole,'streams-source-adapter'].map(role);
 const [firstSource,streams,sequencer]=[firstSourceRole,'streams-verifier','sequencer'].map(role);
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const timestamp=BigInt(runtime.blockTimestamp);
 const precise=[precisionA,precisionB];
 const bindings=[
  [oracle,'first()',guards[0]],[oracle,'second()',guards[1]],
  [adapters[0],'source()',firstSource],[adapters[1],'verifier()',streams],
  [adapters[0],chronicle?'feedId()':'priceId()',feedIds[0]],[adapters[1],'feedId()',feedIds[1]],
  ...(chronicle?[[firstSource,'wat()',feedIds[0]],[firstSource,'decimals()',precisionA]]:
   [[adapters[0],'confidenceLimitPpm()',quantity(params.pythConfidencePpm,1_000_000n,1n)]]),
  ...guards.flatMap((guard,i)=>[[guard,'priceFeed()',adapters[i]],[guard,'sequencerFeed()',sequencer],
   [guard,'recoverySeconds()',recovery],[guard,'decimals()',precise[i]],[adapters[i],'decimals()',precise[i]],
   [adapters[i],'MAXIMUM_PRICE_AGE()',300n]]),
 ];
 const results=await Promise.allSettled([first,second].map(async source=>{
  const call=async(to,sig,words=1)=>{
   const result=await source.request('eth_call',[{to,data:selector(sig)},pin]);
   if(typeof result!=='string'||!new RegExp('^0x[0-9a-f]{'+(64*words)+'}(?![\\s\\S])').test(result))
    throw Error('Malformed finalized oracle result: '+sig);
   return Array.from({length:words},(_,i)=>BigInt('0x'+result.slice(2+64*i,66+64*i)));
  };
  const codeHashes=new Map();
  for(const address of [...guards,...adapters,firstSource,streams,sequencer]){
   const code=await source.request('eth_getCode',[address,pin]);
   if(typeof code!=='string'||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
    createHash('sha256').update(Buffer.from(code.slice(2),'hex')).digest('hex')!==expectedCode.get(address))
    throw Error('Incomplete finalized oracle dependency runtime');
   codeHashes.set(address,keccak256(code));
  }
  if(chronicle&&codeHashes.get(firstSource)!==hash(params.chronicleSourceCodeHash))
   throw Error('Chronicle source runtime differs from the exact plan');
  const hashes=[
   [oracle,'firstCodeHash()',guards[0]],[oracle,'secondCodeHash()',guards[1]],
   [adapters[0],'sourceCodeHash()',firstSource],[adapters[1],'verifierCodeHash()',streams],
   ...guards.flatMap((guard,i)=>[[guard,'priceCodeHash()',adapters[i]],[guard,'sequencerCodeHash()',sequencer]]),
  ];
  for(const [to,sig,want] of [...bindings,...hashes.map(([to,sig,target])=>[to,sig,codeHashes.get(target)])]){
   if((await call(to,sig))[0]!==BigInt(want))throw Error('Finalized oracle binding changed: '+sig);
  }
  const round=async address=>{
   const r=await call(address,'latestRoundData()',5);
   if(r[0]===0n||r[0]>=1n<<80n||r[4]<r[0]||r[4]>=1n<<80n||r[2]===0n||r[3]<r[2]||r[3]>timestamp)
    throw Error('Invalid finalized oracle round');
   return r;
  };
  const sequencerRound=await round(sequencer);
  if(sequencerRound[1]!==0n||timestamp-sequencerRound[2]<=recovery)throw Error('Sequencer unavailable or recovering at finalized checkpoint');
  const sources=[];
  for(const [i,guard] of guards.entries()){
   const r=await round(guard),raw=await round(adapters[i]);
   if(raw.some((n,j)=>n!==r[j])||r[1]===0n||r[1]>=1n<<255n||timestamp-r[3]>300n)
    throw Error('Guarded price is stale or differs from its approved adapter');
   sources.push({source:i===0?(chronicle?'CHRONICLE_SCRIBE':'PYTH_CORE'):'CHAINLINK_STREAMS',feedId:feedIds[i],round:String(r[0]),
    updatedAt:String(r[3]),ageSeconds:String(timestamp-r[3]),priceUsd36:String(r[1]*10n**(36n-precise[i]))});
  }
  const prices=sources.map(row=>BigInt(row.priceUsd36)),low=prices[0]<prices[1]?prices[0]:prices[1];
  const high=prices[0]>prices[1]?prices[0]:prices[1],difference=high-low;
  if(difference>low*2n/100n)throw Error('Finalized oracle prices differ by more than the approved limit');
  const allowed=low>=995n*10n**33n&&low<=1005n*10n**33n;
  const result=await call(oracle,'read()',2);
  if(result[0]!==low||result[1]!==BigInt(allowed))throw Error('Reserve oracle differs from independently checked finalized rounds');
  return {feeds:sources,masterUsd36:String(low),differenceBpsFloor:String(difference*10_000n/low),
   sequencerStartedAt:String(sequencerRound[2]),oracleAllowsIssuanceAtCheckpoint:allowed};
 }));
 const [a,b]=results.map(result=>{
  if(result.status==='rejected')throw result.reason;
  return result.value;
 });
 if(JSON.stringify(a)!==JSON.stringify(b))throw Error('Finalized oracle observations disagree between the two providers');
 if(input.nowSeconds===undefined&&BigInt(Math.floor(Date.now()/1000))-timestamp>3600n)
  throw Error('Finalized oracle evidence expired before completion');
 return {status:'FINALIZED_BASE_ORACLE_ROUNDS_MATCHED',chainId:'8453',originalPlanSha256:input.expectedPlanDigest,
  contractSetDigest:input.contractSetDigest,checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash,
   timestamp:runtime.blockTimestamp},...a,providerCommercialAccessVerified:false,
  currentUpdateCadenceQualified:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,manifest,contractSetDigest,output]=process.argv.slice(2);
  if(process.argv.length!==7||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [planBytes,runtimeManifest]=await Promise.all([boundedFile(plan,1_048_576),boundedFile(manifest,65_536)]);
  const reader=slot=>new HttpsReserveReader(baseDeploymentProviderConfig(slot));
  const result=await verifyBaseReserveOracle({planBytes,expectedPlanDigest,runtimeManifest,contractSetDigest,
   first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote finalized oracle health observation; no updates submitted.');
 }catch{
  console.error('No oracle health report written. Check approved bindings, provider finality, sequencer and price evidence.');
  process.exitCode=1;
 }
}
