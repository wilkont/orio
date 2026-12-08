import {createHash} from 'node:crypto';
import {chainObject} from './chain-evidence.ts';
import {maximumGateEvidenceBytes} from './release.ts';
import type {Deployment} from './release.ts';

export const baseProviderFiles={
 pythEntitlement:'pyth-production-entitlement.txt',streamsEntitlement:'chainlink-production-entitlement.txt',
 signedDelivery:'base-signed-price-delivery.json',
} as const;
export type BaseProviderDocuments=Record<keyof typeof baseProviderFiles,Buffer>;
const roles=Object.keys(baseProviderFiles) as (keyof BaseProviderDocuments)[];
const exact=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const parse=(bytes:Buffer)=>chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;
export const pythUsdcFeed='0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a';
export const chainlinkStreamsV3Feed=/^0x(?:0003|1003)[0-9a-f]{60}(?![\s\S])/;
const positiveTimestamp=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;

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
  if(!exact(digests,roles)||!exact(documents,roles))throw Error();
  const documentDigests=Object.fromEntries(roles.map(role=>{
   const bytes=documents[role];
   if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>maximumGateEvidenceBytes||
    !new TextDecoder('utf-8',{fatal:true}).decode(bytes).trim())throw Error();
   const digest=createHash('sha256').update(bytes).digest('hex');
   if(digests[role]!==digest)throw Error();
   return [role,digest];
  }));
  const delivery=parse(documents.signedDelivery);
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
