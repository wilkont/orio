import {createHash} from 'node:crypto';
import type {Deployment} from '../../src/release.ts';

export const syntheticPythId='0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a';
export const syntheticStreamsId='0x0003'+'a'.repeat(60);

export function syntheticProviderBundle(deployment:Deployment,now:number,guards:readonly string[],
 options:{expires?:number;deliveryStatus?:string;age?:number}={}){
 const providerDocuments={
  pythEntitlement:Buffer.from('Synthetic entitlement fixture only — not a Pyth contract'),
  streamsEntitlement:Buffer.from('Synthetic entitlement fixture only — not a Chainlink contract'),
  signedDelivery:Buffer.from(JSON.stringify({status:options.deliveryStatus??'AUTHENTICATED_SIGNED_DELIVERY_QUALIFIED',
   chainId:deployment.chainId,contractSetDigest:deployment.contractSetDigest,firstObservedAtMs:now-20_000,lastObservedAtMs:now-2_000,
   sources:[
    {product:'PYTH_CORE_HERMES',feedId:syntheticPythId,
     guard:guards[0],sampleCount:4,maximumObservedAgeSeconds:options.age??300},
    {product:'CHAINLINK_DATA_STREAMS',feedId:syntheticStreamsId,guard:guards[1],sampleCount:4,maximumObservedAgeSeconds:8},
   ]})),
 };
 const {chainId,projectId,releaseDigest,contractSetDigest}=deployment;
 return {providerDocuments,basePriceProviders:{status:'APPROVED_SIGNED_PRICE_PROVIDERS',chainId,projectId,releaseDigest,
  contractSetDigest,entitlementValidUntilMs:options.expires??now+86400000,
  documents:Object.fromEntries(Object.entries(providerDocuments).map(([role,bytes])=>[role,createHash('sha256').update(bytes).digest('hex')]))}};
}
