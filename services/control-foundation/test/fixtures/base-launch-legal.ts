import { createHash } from 'node:crypto';
import type { Deployment } from '../../src/release.ts';

export function syntheticLegalBundle(deployment:Deployment,option?:'draft'|'wildcard'|'unreviewed'|'different-release'){
  const termsVersion='fixture-v1';
  const encode=(data:unknown)=>Buffer.from(JSON.stringify(data));
  const legalDocuments={
    terms:encode({schemaVersion:1,status:option==='draft'?'DRAFT':'ADOPTED',version:termsVersion,body:'Disconnected test text.'}),
    schedule:encode({schemaVersion:1,status:'APPROVED_FOR_RELEASE',termsVersion,permissionlessDirectAccessReviewed:option!=='unreviewed',
      markets:[{jurisdiction:option==='wildcard'?'*':'US',services:['purchase','redemption']}]}),
    classification:Buffer.from('Synthetic scope determination.'),
    reserveRights:Buffer.from('Synthetic reserve-rights record.'),
  };
  const {chainId,projectId,releaseDigest,contractSetDigest}=deployment;
  const legal=encode({schemaVersion:1,chainId,projectId,releaseDigest:option==='different-release'?'0'.repeat(64):releaseDigest,
    contractSetDigest,company:'ORIO Inc.',termsVersion,documents:Object.fromEntries(Object.entries(legalDocuments)
      .map(([role,bytes])=>[role,createHash('sha256').update(bytes).digest('hex')]))});
  return {legal,legalDocuments};
}
