import { createHash,createPublicKey,verify } from 'node:crypto';
import { gasReference } from './gas-policy.ts';

const digest=/^[a-f0-9]{64}(?![\s\S])/;
const signingHash=/^0x[a-f0-9]{64}(?![\s\S])/;
const arn=/^arn:aws:kms:us-east-1:720232346199:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
const address=/^0x[a-f0-9]{40}(?![\s\S])/;
const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const is=(value:unknown,pattern:RegExp)=>typeof value==='string'&&pattern.test(value);

export interface CompanyBundleSigningApproval {
 transactionId:string;quoteDigest:string;draftSha256:string;liquidityEvidenceDigest:string;
 signingDigest:string;relayer:string;keyArn:string;packageSha256:string;
 issuedAt:number;expiresAt:number;signature:string;
}
export interface CompanyBundleSigningTrust {
 publicKeyPem:Buffer;expectedPublicKeySha256:string;expectedPackageSha256:string;
 expectedKeyArn:string;expectedRelayer:string;
}

export function companyBundleSigningApprovalBytes(a:Omit<CompanyBundleSigningApproval,'signature'>){
 return Buffer.from(JSON.stringify(['ORIO-LOCAL-BASE-COMPANY-BUNDLE-SIGNING/v1','720232346199','us-east-1','8453',
  a.transactionId,a.quoteDigest,a.draftSha256,a.liquidityEvidenceDigest,a.signingDigest,a.relayer,a.keyArn,a.packageSha256,
  a.issuedAt,a.expiresAt]));
}

export function verifyCompanyBundleSigningApproval(a:CompanyBundleSigningApproval,trust:CompanyBundleSigningTrust,now:number){
 const fields=['transactionId','quoteDigest','draftSha256','liquidityEvidenceDigest','signingDigest','relayer','keyArn',
  'packageSha256','issuedAt','expiresAt','signature'];
 if(!a||typeof a!=='object'||Object.keys(a).length!==fields.length||!fields.every(key=>Object.hasOwn(a,key))||
  ![a.quoteDigest,a.draftSha256,a.liquidityEvidenceDigest,a.packageSha256].every(value=>is(value,digest))||
  !is(a.signingDigest,signingHash)||!is(a.relayer,address)||a.relayer==='0x'+'0'.repeat(40)||!is(a.keyArn,arn)||
  a.keyArn!==trust.expectedKeyArn||a.relayer!==trust.expectedRelayer||a.packageSha256!==trust.expectedPackageSha256||
  ![now,a.issuedAt,a.expiresAt].every(Number.isSafeInteger)||a.issuedAt<=0||a.issuedAt>now||now>=a.expiresAt||
  a.expiresAt-a.issuedAt>15_000||!Buffer.isBuffer(trust.publicKeyPem)||trust.publicKeyPem.length>8192||
  sha(trust.publicKeyPem)!==trust.expectedPublicKeySha256||!is(a.signature,/^[a-zA-Z0-9+/]{86}==(?![\s\S])/))
  throw Error('Untrusted or expired company signing approval');
 gasReference(a.transactionId);
 const key=createPublicKey(trust.publicKeyPem),bytes=companyBundleSigningApprovalBytes(a),signature=Buffer.from(a.signature,'base64');
 if(key.asymmetricKeyType!=='ed25519'||signature.length!==64||signature.toString('base64')!==a.signature||!verify(null,bytes,key,signature))
  throw Error('Invalid company signing approval signature');
 return sha(Buffer.concat([bytes,signature]));
}
