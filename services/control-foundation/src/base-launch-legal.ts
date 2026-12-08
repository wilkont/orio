import { createHash } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { maximumGateEvidenceBytes } from './release.ts';
import type { Deployment } from './release.ts';

export const baseLegalFiles={
  terms:'customer-terms.json', schedule:'eligibility-schedule.json',
  classification:'legal-determination.md', reserveRights:'reserve-rights.md',
} as const;
export type BaseLaunchLegalDocuments=Record<keyof typeof baseLegalFiles,Buffer>;
const roles=Object.keys(baseLegalFiles) as (keyof typeof baseLegalFiles)[];
const services=new Set(['purchase','redemption','transfer','wallet-recovery','merchant-payments','developer-api']);
const exact=(object:Record<string,unknown>,keys:readonly string[])=>
  Object.keys(object).length===keys.length&&keys.every(key=>Object.hasOwn(object,key));
const decode=(bytes:Buffer)=>new TextDecoder('utf-8',{fatal:true}).decode(bytes);
const parse=(bytes:Buffer)=>chainObject(JSON.parse(decode(bytes)));

/** Validate the approved bundle's scope and byte identity, not its legal merits. */
export function verifyBaseLaunchLegal(deployment:Deployment,evidence:Buffer,documents:BaseLaunchLegalDocuments) {
  try {
    const manifest=parse(evidence);
    const {termsVersion,company}=manifest;
    if(!exact(manifest,['schemaVersion','chainId','projectId','releaseDigest','contractSetDigest','company','termsVersion','documents'])||
       manifest.schemaVersion!==1||manifest.chainId!=='8453'||manifest.chainId!==deployment.chainId||
       manifest.projectId!==deployment.projectId||manifest.releaseDigest!==deployment.releaseDigest||
       manifest.contractSetDigest!==deployment.contractSetDigest||company!=='ORIO Inc.'||
       typeof termsVersion!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?![\s\S])/.test(termsVersion))throw Error();
    const hashes=chainObject(manifest.documents);
    if(!exact(hashes,roles)||!exact(documents,roles))throw Error();
    const documentDigests=Object.fromEntries(roles.map(role=>{
      const bytes=documents[role];
      if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maximumGateEvidenceBytes||!decode(bytes).trim())throw Error();
      const digest=createHash('sha256').update(bytes).digest('hex');
      if(digest!==hashes[role])throw Error();
      return [role,digest];
    }));
    const terms=parse(documents.terms);
    if(!exact(terms,['schemaVersion','status','version','body'])||terms.schemaVersion!==1||
       terms.status!=='ADOPTED'||terms.version!==termsVersion||typeof terms.body!=='string'||!terms.body.trim())throw Error();
    const schedule=parse(documents.schedule);
    if(!exact(schedule,['schemaVersion','status','termsVersion','permissionlessDirectAccessReviewed','markets'])||
       schedule.schemaVersion!==1||schedule.status!=='APPROVED_FOR_RELEASE'||schedule.termsVersion!==termsVersion||
       schedule.permissionlessDirectAccessReviewed!==true||!Array.isArray(schedule.markets)||!schedule.markets.length)throw Error();
    let previous='';
    for(const entry of schedule.markets){
      const market=chainObject(entry);
      const {jurisdiction,services:scope}=market;
      if(!exact(market,['jurisdiction','services'])||typeof jurisdiction!=='string'||
         !/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?(?![\s\S])/.test(jurisdiction)||jurisdiction<=previous||
         !Array.isArray(scope)||!scope.length||
         !scope.every((service,index)=>typeof service==='string'&&services.has(service)&&(index===0||scope[index-1]<service)))throw Error();
      previous=jurisdiction;
    }
    return {company,termsVersion,marketCount:schedule.markets.length,documentDigests};
  }catch{
    throw Error('Signed legal evidence lacks exact adopted terms, an approved eligibility schedule or qualified legal attachments');
  }
}
