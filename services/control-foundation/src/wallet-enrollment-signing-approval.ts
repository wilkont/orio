import { createHash,createPublicKey,verify } from 'node:crypto';
import type { CompanyBundleSigningTrust } from './company-bundle-signing-approval.ts';

export interface WalletEnrollmentSigningApproval {
 transactionId:string; quoteDigest:string; draftSha256:string; signingDigest:string;
 relayer:string; keyArn:string; packageSha256:string; issuedAt:number; expiresAt:number; signature:string;
}

export type WalletEnrollmentSigningTrust = CompanyBundleSigningTrust;

export function walletEnrollmentSigningApprovalBytes(a:Omit<WalletEnrollmentSigningApproval,'signature'>){
 return Buffer.from(JSON.stringify(['ORIO-LOCAL-BASE-WALLET-ENROLLMENT-SIGNING/v1','720232346199','us-east-1','8453',
  a.transactionId,a.quoteDigest,a.draftSha256,a.signingDigest,a.relayer,a.keyArn,a.packageSha256,a.issuedAt,a.expiresAt]));
}

export function verifyWalletEnrollmentSigningApproval(a:WalletEnrollmentSigningApproval,trust:WalletEnrollmentSigningTrust,now:number){
 const fields=['transactionId','quoteDigest','draftSha256','signingDigest','relayer','keyArn','packageSha256','issuedAt','expiresAt','signature'];
 const digest=/^[a-f0-9]{64}(?![\s\S])/;
 const valid=(value:unknown,pattern:RegExp)=>typeof value==='string'&&pattern.test(value);
 if(!a||typeof a!=='object'||Object.keys(a).length!==fields.length||!fields.every(field=>Object.hasOwn(a,field))||
  !valid(a.transactionId,/^base-wallet-enrollment:0x[a-f0-9]{40}(?![\s\S])/)||
  ![a.quoteDigest,a.draftSha256,a.packageSha256].every(value=>valid(value,digest))||
  !valid(a.signingDigest,/^0x[a-f0-9]{64}(?![\s\S])/)||!valid(a.relayer,/^0x[a-f0-9]{40}(?![\s\S])/)||
  !valid(a.keyArn,/^arn:aws:kms:us-east-1:720232346199:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/)||
  a.keyArn!==trust.expectedKeyArn||a.relayer!==trust.expectedRelayer||a.packageSha256!==trust.expectedPackageSha256||
  ![now,a.issuedAt,a.expiresAt].every(Number.isSafeInteger)||a.issuedAt<=0||a.issuedAt>now||now>=a.expiresAt||
  a.expiresAt-a.issuedAt>15_000||!valid(a.signature,/^[a-zA-Z0-9+/]{86}==(?![\s\S])/)||
  !Buffer.isBuffer(trust.publicKeyPem)||!trust.publicKeyPem.length||trust.publicKeyPem.length>8192||
  createHash('sha256').update(trust.publicKeyPem).digest('hex')!==trust.expectedPublicKeySha256)
  throw Error('Untrusted or expired wallet enrollment signing approval');
 const key=createPublicKey(trust.publicKeyPem),bytes=walletEnrollmentSigningApprovalBytes(a),signature=Buffer.from(a.signature,'base64');
 if(key.asymmetricKeyType!=='ed25519'||signature.length!==64||signature.toString('base64')!==a.signature||!verify(null,bytes,key,signature))
  throw Error('Invalid wallet enrollment signing approval signature');
 return createHash('sha256').update(bytes).update(signature).digest('hex');
}
