import { createHash } from 'node:crypto';
import { approvalBytes, evaluateRelease, gates } from './release.ts';
import type { Approval, Deployment } from './release.ts';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
/** Reconstruct the immutable controller commitment from the exact approved release.
 * An archived evaluation time must come from a verified finalized activation receipt. */
export function verifyBaseActivationApprovalSet(input:{
 deployment:Deployment;approvals:unknown;gateEvidence:unknown;trustRegistryBytes:Buffer;
 expectedTrustDigest:string;evaluatedAtMs:number;
}){
 const {deployment,approvals,gateEvidence,trustRegistryBytes,expectedTrustDigest,evaluatedAtMs}=input;
 if(deployment?.mode!=='public-live'||deployment.chainId!=='8453'||
    !Buffer.isBuffer(trustRegistryBytes)||!trustRegistryBytes.length||trustRegistryBytes.length>1_048_576||
    sha(trustRegistryBytes)!==expectedTrustDigest)throw Error('Unapproved trust registry or release scope');
 const trust:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(trustRegistryBytes));
 if(!evaluateRelease(deployment,approvals,trust,evaluatedAtMs,gateEvidence).financialEnabled)
  throw Error('Exact public launch approvals are not valid');
 const byGate=new Map((approvals as Approval[]).map(a=>[a.gate,a]));
 const ordered=gates.map(g=>byGate.get(g)!);
 return {earliestExpiryMs:Math.min(...ordered.map(a=>a.expiresAt)),
  approvalSetDigest:'0x'+sha(Buffer.from(JSON.stringify(['ORIO-SPC-PUBLIC-ACTIVATION/v1',expectedTrustDigest,
   ordered.map(a=>[approvalBytes(a).toString('base64'),a.signature])])))};
}
