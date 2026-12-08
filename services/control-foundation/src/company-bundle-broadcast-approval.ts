import {createHash,createPublicKey,verify} from 'node:crypto';
import {gasDigest,gasReference} from './gas-policy.ts';

const digest=/^[a-f0-9]{64}(?![\s\S])/;
const nativeHash=/^0x[a-f0-9]{64}(?![\s\S])/;
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

export interface CompanyBundleBroadcastApproval {
 transactionId:string;transactionHash:string;archiveSha256:string;completionDigest:string;
 readinessDigest:string;packageSha256:string;issuedAt:number;expiresAt:number;signature:string;
}

export interface CompanyBundleBroadcastTrust {
 publicKeyPem:Buffer;expectedPublicKeySha256:string;expectedPackageSha256:string;
}

export interface CompanyBundleBroadcastReadiness {
 chainId:'8453';transactionId:string;transactionHash:string;quoteDigest:string;userOperationHash:string;
 signedNativePayloadSha256:string;archiveSha256:string;completionDigest:string;walletEvidenceDigest:string;
 liquidityEvidenceDigest:string;observedAt:number;expiresAt:number;evidenceDigest:string;
 status:'COMPANY_BASE_BROADCAST_PREREQUISITES_OBSERVED';entryPointValidationVerified:false;
 nonceLockedOnChain:false;broadcastAuthorized:false;submitted:false;financialExecutionEnabled:false;
}

export function validateCompanyBundleBroadcastReadiness(readiness:CompanyBundleBroadcastReadiness){
 const {evidenceDigest,status,entryPointValidationVerified,nonceLockedOnChain,broadcastAuthorized,submitted,
  financialExecutionEnabled,...facts}=readiness;
 if(status!=='COMPANY_BASE_BROADCAST_PREREQUISITES_OBSERVED'||facts.chainId!=='8453'||
  [entryPointValidationVerified,nonceLockedOnChain,broadcastAuthorized,submitted,financialExecutionEnabled].some(value=>value!==false)||
  ![facts.quoteDigest,facts.signedNativePayloadSha256,facts.archiveSha256,facts.completionDigest,
   facts.walletEvidenceDigest,facts.liquidityEvidenceDigest].every(value=>typeof value==='string'&&digest.test(value))||
  ![facts.userOperationHash,facts.transactionHash].every(value=>typeof value==='string'&&nativeHash.test(value))||
  ![facts.observedAt,facts.expiresAt].every(Number.isSafeInteger)||facts.observedAt<=0||facts.observedAt>=facts.expiresAt||
  facts.expiresAt-facts.observedAt>15_000||evidenceDigest!==gasDigest(['ORIO-COMPANY-BASE-BROADCAST-READINESS/v1',facts]))
  throw Error('Invalid company broadcast readiness evidence');
 gasReference(facts.transactionId);
}

export function companyBundleBroadcastApprovalBytes(approval:Omit<CompanyBundleBroadcastApproval,'signature'>){
 return Buffer.from(JSON.stringify(['ORIO-LOCAL-BASE-COMPANY-BUNDLE-BROADCAST/v1','720232346199','us-east-1','8453',
  approval.transactionId,approval.transactionHash,approval.archiveSha256,approval.completionDigest,
  approval.readinessDigest,approval.packageSha256,approval.issuedAt,approval.expiresAt]));
}

export function verifyCompanyBundleBroadcastApproval(approval:CompanyBundleBroadcastApproval,trust:CompanyBundleBroadcastTrust,now:number){
 const fields=['transactionId','transactionHash','archiveSha256','completionDigest','readinessDigest','packageSha256',
  'issuedAt','expiresAt','signature'];
 if(!approval||Object.keys(approval).length!==fields.length||!fields.every(key=>Object.hasOwn(approval,key))||
  typeof approval.transactionHash!=='string'||!nativeHash.test(approval.transactionHash)||
  ![approval.archiveSha256,approval.completionDigest,approval.readinessDigest,approval.packageSha256]
   .every(value=>typeof value==='string'&&digest.test(value))||approval.packageSha256!==trust.expectedPackageSha256||
  ![now,approval.issuedAt,approval.expiresAt].every(Number.isSafeInteger)||approval.issuedAt<=0||approval.issuedAt>now||
  now>=approval.expiresAt||approval.expiresAt-approval.issuedAt>15_000||
  !Buffer.isBuffer(trust.publicKeyPem)||trust.publicKeyPem.length>8192||sha(trust.publicKeyPem)!==trust.expectedPublicKeySha256||
  typeof approval.signature!=='string'||!/^[a-zA-Z0-9+/]{86}==(?![\s\S])/.test(approval.signature))
  throw Error('Untrusted or expired company broadcast approval');
 gasReference(approval.transactionId);
 const key=createPublicKey(trust.publicKeyPem),bytes=companyBundleBroadcastApprovalBytes(approval);
 const signature=Buffer.from(approval.signature,'base64');
 if(key.asymmetricKeyType!=='ed25519'||signature.toString('base64')!==approval.signature||!verify(null,bytes,key,signature))
  throw Error('Invalid company broadcast approval signature');
 return sha(Buffer.concat([bytes,signature]));
}
