import { chainHash,chainObject,chainQuantity } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import { gasDigest,gasUnits } from './gas-policy.ts';

const oracle='0x420000000000000000000000000000000000000f';
const hex=(n:bigint)=>'0x'+n.toString(16);
const abiWord=(n:bigint)=>n.toString(16).padStart(64,'0');
const digest=/^[0-9a-f]{64}(?![\s\S])/;
const cap=(n:bigint,bps:bigint)=>(n*bps+9_999n)/10_000n;

export function bindBaseWalletFeeBasis(walletActionDigest:string,feeBasisDigest:string){
 if(!digest.test(walletActionDigest)||!digest.test(feeBasisDigest))throw Error('Invalid Base fee basis binding');
 return gasDigest(['ORIO-BASE-WALLET-QUOTE/v2',walletActionDigest,feeBasisDigest]);
}

export async function observeBaseFeeOracle(first:ReserveReader,second:ReserveReader,unsignedBundleBytes:string,
 outerGasLimit:string,clock=()=>Math.floor(Date.now()/1000)){
 const size=gasUnits(unsignedBundleBytes,true),gas=gasUnits(outerGasLimit,true);
 if(size>131_072n||gas>100_000_000n||first===second||!first.sourceId.trim()||!second.sourceId.trim()||first.sourceId===second.sourceId)
  throw Error('Invalid Base fee observation scope');
 const block=(value:unknown)=>{
  const input=chainObject(value);
  return {height:chainQuantity(input.number),hash:chainHash(input.hash),timestamp:chainQuantity(input.timestamp),
   baseFeeWei:chainQuantity(input.baseFeePerGas)};
 };
 const readers=[first,second] as const;
 const heads=await Promise.all(readers.map(async reader=>{
  if(await reader.request('eth_chainId',[])!=='0x2105')throw Error('Base fee source chain mismatch');
  return block(await reader.request('eth_getBlockByNumber',['latest',false]));
 }));
 const height=heads[0]!.height<heads[1]!.height?heads[0]!.height:heads[1]!.height;
 const read=async(reader:ReserveReader,head:(typeof heads)[number])=>{
  const anchor=async()=>{
   const b=block(await reader.request('eth_getBlockByNumber',[hex(height),false]));
   if(b.height!==height||(head.height===height&&(b.hash!==head.hash||b.timestamp!==head.timestamp||b.baseFeeWei!==head.baseFeeWei)))
    throw Error('Base pricing anchor changed');
   return b;
  };
  const b=await anchor(),pin={blockHash:b.hash,requireCanonical:true};
  const call=async(selector:string,value:bigint)=>{
   const raw=await reader.request('eth_call',[{to:oracle,data:selector+abiWord(value)},pin]);
   if(typeof raw!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(raw))throw Error('Malformed Base fee oracle reply');
   return BigInt(raw).toString();
  };
  const [l1FeeWei,operatorFeeWei]=await Promise.all([call('0xf1c7a58b',size),call('0x275aedd2',gas)]);
  const again=await anchor();
  if(again.hash!==b.hash||again.timestamp!==b.timestamp||again.baseFeeWei!==b.baseFeeWei)throw Error('Base pricing anchor changed');
  return {blockNumber:String(b.height),blockHash:b.hash,blockTimestamp:String(b.timestamp),baseFeeWei:String(b.baseFeeWei),
   l1FeeWei,operatorFeeWei,unsignedBundleBytes,outerGasLimit};
 };
 const [a,b]=await Promise.all([read(first,heads[0]!),read(second,heads[1]!)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Base fee sources disagree');
 const now=clock();
 if(!Number.isSafeInteger(now)||height===0n||BigInt(a.blockTimestamp)>BigInt(now)||BigInt(now)-BigInt(a.blockTimestamp)>60n||
    a.l1FeeWei==='0')throw Error('Base fee pricing observation is invalid or stale');
 return {...a,chainId:'8453' as const,oracle,status:'UNFINALIZED_PRICE_ESTIMATE_ONLY' as const,sources:readers.map(r=>r.sourceId)};
}

/** Separate or inclusive, never both. The private policy and fee-coverage
 * attestation come from a qualified bundler, not from a wallet request. */
export function applyBaseFeeTerms(
 observation:Awaited<ReturnType<typeof observeBaseFeeOracle>>,
 input:{bundleOperationCount:number;executionGasLimit:string;preVerificationGas:string;maxFeePerGasWei:string;maxPriorityFeePerGasWei:string;
  policyDigest:string;coverageDigest:string;bufferBps:number;attribution:
    {mode:'SEPARATE'}|{mode:'ENTRYPOINT_INCLUSIVE';includedL1Wei:string;includedOperatorWei:string}},
 nowSeconds:number,
){
 const maxFee=gasUnits(input.maxFeePerGasWei,true),priority=gasUnits(input.maxPriorityFeePerGasWei),
  preVerification=gasUnits(input.preVerificationGas,true),allGas=gasUnits(input.executionGasLimit,true);
 const now=BigInt(nowSeconds),asOf=gasUnits(observation.blockTimestamp,true);
 if(observation.status!=='UNFINALIZED_PRICE_ESTIMATE_ONLY'||observation.chainId!=='8453'||observation.oracle!==oracle||
   !Number.isSafeInteger(nowSeconds)||now<asOf||now-asOf>60n||input.bundleOperationCount!==1||
   !digest.test(input.policyDigest)||!digest.test(input.coverageDigest)||preVerification>allGas||
   !Number.isSafeInteger(input.bufferBps)||input.bufferBps<10_000||input.bufferBps>30_000||
   maxFee<gasUnits(observation.baseFeeWei)+priority)throw Error('Base fee plan is not supported by current evidence');
 const padding=BigInt(input.bufferBps);
 const observedL1Cap=cap(gasUnits(observation.l1FeeWei,true),padding);
 const observedOperatorCap=cap(gasUnits(observation.operatorFeeWei),padding);
 let l1=observedL1Cap,operator=observedOperatorCap;
 if(input.attribution.mode==='ENTRYPOINT_INCLUSIVE'){
  const includedL1=gasUnits(input.attribution.includedL1Wei),includedOperator=gasUnits(input.attribution.includedOperatorWei);
  if(includedL1<l1||includedOperator<operator||includedL1+includedOperator>preVerification*maxFee)
   throw Error('Bundler does not prove embedded fee coverage');
  l1=0n;operator=0n;
 }else if(input.attribution.mode!=='SEPARATE')throw Error('Unknown or ambiguous Base fee attribution');
 const terms={executionGasLimit:input.executionGasLimit,maxFeePerGasWei:input.maxFeePerGasWei,l1DataFeeCapWei:String(l1),
  otherNetworkFeeCapWei:String(operator)};
 return {...terms,attribution:input.attribution.mode,estimatedNetworkCapWei:String(allGas*maxFee+l1+operator),
  basisDigest:gasDigest({observation,input,terms}),chargeAuthorized:false};
}
