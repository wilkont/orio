import {createHash} from 'node:crypto';
import {chainObject} from './chain-evidence.ts';
import {maximumGateEvidenceBytes} from './release.ts';
import type {Deployment} from './release.ts';

export const baseProviderFiles={
 pythEntitlement:'pyth-production-entitlement.txt',streamsEntitlement:'chainlink-production-entitlement.txt',
 signedDelivery:'base-signed-price-delivery.json',
} as const;
export const baseChronicleProviderFiles={
 chronicleEntitlement:'chronicle-production-entitlement.txt',streamsEntitlement:baseProviderFiles.streamsEntitlement,
 signedDelivery:'base-chronicle-finalized-price-delivery.json',
} as const;
export type BaseProviderDocuments=Record<keyof typeof baseProviderFiles,Buffer>|Record<keyof typeof baseChronicleProviderFiles,Buffer>;
const exact=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const parse=(bytes:Buffer)=>chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;
export const pythUsdcFeed='0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a';
export const chainlinkStreamsV3Feed=/^0x(?:0003|1003)[0-9a-f]{60}(?![\s\S])/;
const positiveTimestamp=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const nonzeroHash=(v:unknown):v is string=>typeof v==='string'&&hash.test(v)&&BigInt(v)>0n;
const nonzeroAddress=(v:unknown):v is string=>typeof v==='string'&&address.test(v)&&BigInt(v)>0n;

export function baseProviderFilesForOperations(operations:Buffer){
 const policy=chainObject(parse(operations).basePriceProviders);
 return Object.hasOwn(chainObject(policy.documents),'chronicleEntitlement')?baseChronicleProviderFiles:baseProviderFiles;
}

export function verifyChronicleDelivery(delivery:Record<string,unknown>,nowMs:number){
 if(!positiveTimestamp(nowMs))throw Error('Expected a valid provider evidence clock');
 if(!exact(delivery,['status','chainId','contractSetDigest','observations','sources'])||
    delivery.status!=='FINALIZED_SIGNED_PRICE_DELIVERY_QUALIFIED'||!Array.isArray(delivery.sources)||delivery.sources.length!==2||
    !Array.isArray(delivery.observations)||delivery.observations.length<2||delivery.observations.length>128)throw Error();
 const first=chainObject(delivery.sources[0]),second=chainObject(delivery.sources[1]);
 if(!exact(first,['product','feedId','guard','source','sourceCodeHash','precision'])||
    first.product!=='CHRONICLE_SCRIBE'||!nonzeroHash(first.feedId)||!nonzeroAddress(first.guard)||
    !nonzeroAddress(first.source)||!nonzeroHash(first.sourceCodeHash)||typeof first.precision!=='number'||
    !Number.isInteger(first.precision)||first.precision<0||first.precision>18||
    !exact(second,['product','feedId','guard'])||second.product!=='CHAINLINK_DATA_STREAMS'||
    typeof second.feedId!=='string'||!chainlinkStreamsV3Feed.test(second.feedId)||!nonzeroAddress(second.guard)||
    first.guard===second.guard||first.source===first.guard||first.source===second.guard)throw Error();
 let previousBlock=0,previousTime=0;
 const hashes=new Set<string>(),published=[0,0],updates=[0,0];
 const samples:{blockNumber:number;blockHash:string;timestamp:number;updatedAt:number[]}[]=[];
 for(const entry of delivery.observations){
  const row=chainObject(entry);
  if(!exact(row,['blockNumber','blockHash','timestamp','updatedAt'])||!positiveTimestamp(row.blockNumber)||
     row.blockNumber<=previousBlock||!nonzeroHash(row.blockHash)||hashes.has(row.blockHash)||
     !positiveTimestamp(row.timestamp)||row.timestamp<=previousTime||row.timestamp>Math.floor(nowMs/1000)||
     previousTime!==0&&row.timestamp-previousTime>300||!Array.isArray(row.updatedAt)||row.updatedAt.length!==2)throw Error();
  for(const [i,value] of row.updatedAt.entries()){
   if(!positiveTimestamp(value)||value>row.timestamp||row.timestamp-value>300||value<published[i]!||
      published[i]!==0&&value-published[i]!>300)throw Error();
   if(value>published[i]!)updates[i]=(updates[i]??0)+1;
   published[i]=value;
  }
  hashes.add(row.blockHash);
  samples.push({blockNumber:row.blockNumber,blockHash:row.blockHash,timestamp:row.timestamp,updatedAt:[...published]});
  previousBlock=row.blockNumber;
  previousTime=row.timestamp;
 }
 if(updates.some(count=>count<2)||Math.floor(nowMs/1000)-previousTime>3600)throw Error();
 return {feeds:[{guard:first.guard,feedId:first.feedId},{guard:second.guard,feedId:second.feedId}],
  chronicle:{source:first.source,sourceCodeHash:first.sourceCodeHash,precision:first.precision,samples}};
}

/** Checks owner-signed scope and exact supporting bytes, not the truth of vendor claims.
 * The delivery record remains distinct from a public checkpoint observation. */
export function verifyBaseLaunchProviders(deployment:Deployment,operations:Buffer,documents:BaseProviderDocuments,
 nowMs:number,approvalExpiryMs:number){
 try{
  const policy=chainObject(parse(operations).basePriceProviders);
  if(!exact(policy,['status','chainId','projectId','releaseDigest','contractSetDigest','entitlementValidUntilMs','documents'])||
   policy.status!=='APPROVED_SIGNED_PRICE_PROVIDERS'||policy.chainId!=='8453'||policy.chainId!==deployment.chainId||
   policy.projectId!==deployment.projectId||policy.releaseDigest!==deployment.releaseDigest||
   policy.contractSetDigest!==deployment.contractSetDigest||!positiveTimestamp(policy.entitlementValidUntilMs)||
   policy.entitlementValidUntilMs<approvalExpiryMs||policy.entitlementValidUntilMs<=nowMs)throw Error();
  const digests=chainObject(policy.documents);
  const fileSet=baseProviderFilesForOperations(operations);
  const roles=Object.keys(fileSet);
  if(!exact(digests,roles)||!exact(documents,roles))throw Error();
  const supplied=chainObject(documents);
  const documentDigests=Object.fromEntries(roles.map(role=>{
   const bytes=supplied[role];
   if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>maximumGateEvidenceBytes||
    !new TextDecoder('utf-8',{fatal:true}).decode(bytes).trim())throw Error();
   const digest=createHash('sha256').update(bytes).digest('hex');
   if(digests[role]!==digest)throw Error();
   return [role,digest];
  }));
  const delivery=parse(documents.signedDelivery);
  if(delivery.chainId!==deployment.chainId||delivery.contractSetDigest!==deployment.contractSetDigest)throw Error();
  if(fileSet===baseChronicleProviderFiles)
   return {documentDigests,...verifyChronicleDelivery(delivery,nowMs),entitlementValidUntilMs:policy.entitlementValidUntilMs};
  if(!exact(delivery,['status','chainId','contractSetDigest','firstObservedAtMs','lastObservedAtMs','sources'])||
   delivery.status!=='AUTHENTICATED_SIGNED_DELIVERY_QUALIFIED'||delivery.chainId!==deployment.chainId||
   delivery.contractSetDigest!==deployment.contractSetDigest||
   !positiveTimestamp(delivery.firstObservedAtMs)||!positiveTimestamp(delivery.lastObservedAtMs)||
   delivery.firstObservedAtMs>=delivery.lastObservedAtMs||delivery.lastObservedAtMs>nowMs||
   !Array.isArray(delivery.sources)||delivery.sources.length!==2)throw Error();
  const feeds=delivery.sources.map((value,i)=>{
   const source=chainObject(value);
   if(!exact(source,['product','feedId','guard','sampleCount','maximumObservedAgeSeconds'])||
    source.product!==(i===0?'PYTH_CORE_HERMES':'CHAINLINK_DATA_STREAMS')||
    typeof source.feedId!=='string'||!hash.test(source.feedId)||
    (i===0?source.feedId!==pythUsdcFeed:!chainlinkStreamsV3Feed.test(source.feedId))||
    typeof source.guard!=='string'||!address.test(source.guard)||BigInt(source.guard)===0n||
    typeof source.sampleCount!=='number'||!Number.isSafeInteger(source.sampleCount)||source.sampleCount<2||
    typeof source.maximumObservedAgeSeconds!=='number'||!Number.isSafeInteger(source.maximumObservedAgeSeconds)||
    source.maximumObservedAgeSeconds<0||source.maximumObservedAgeSeconds>300)throw Error();
   return {guard:source.guard,feedId:source.feedId};
  });
  if(feeds[0]!.guard===feeds[1]!.guard)throw Error();
  return {documentDigests,feeds,entitlementValidUntilMs:policy.entitlementValidUntilMs};
 }catch{
  throw Error('Signed operations evidence lacks qualified production price provider attachments');
 }
}
