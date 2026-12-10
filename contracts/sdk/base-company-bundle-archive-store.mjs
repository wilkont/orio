import {createHash,createPublicKey,verify} from 'node:crypto';
import {GetObjectCommand,PutObjectCommand,S3Client} from '@aws-sdk/client-s3';
import {gasDigest,gasReference} from '../../services/control-foundation/src/gas-policy.ts';
import {verifySignedCompanyBaseBundleSubmission} from './base-company-bundle-submission.mjs';

const account='720232346199',region='us-east-1';
const prefix='protected/base/company-bundles/';
const maximumBytes=152_192;
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const version=/^[a-zA-Z0-9._~+/=-]{1,1024}(?![\s\S])/;
const bucketName=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9](?![\s\S])/;
const kmsArn=/^arn:aws:kms:us-east-1:720232346199:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
const sha=data=>createHash('sha256').update(data).digest('hex');
const exact=(value,fields)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===fields.length&&fields.every(field=>Object.hasOwn(value,field));
const validVersion=value=>typeof value==='string'&&value!=='null'&&version.test(value);
const live=(approval,now)=>Number.isSafeInteger(now)&&now>=approval.issuedAt&&now<approval.expiresAt;
const checksum=reference=>Buffer.from(reference.sha256,'hex').toString('base64');
const sameReservation=(proof,approval)=>proof.transactionId===approval.transactionId&&proof.quoteDigest===approval.quoteDigest&&
 proof.preparationDigest===approval.preparationDigest;

export function companyBundleArchiveAuthorizationBytes(a){
 return Buffer.from(JSON.stringify(['ORIO-COMPANY-BASE-ARCHIVE-READ/v1',account,region,a.bucket,a.encryptionKeyArn,
  a.transactionId,a.quoteDigest,a.preparationDigest,a.draft.versionId,a.draft.sha256,a.draft.bytes,
  a.submission.versionId,a.submission.sha256,a.submission.bytes,a.submissionVerifiedAt,a.issuedAt,a.expiresAt]));
}

export function companyBundleArchiveWriteAuthorizationBytes(a){
 return Buffer.from(JSON.stringify(['ORIO-COMPANY-BASE-ARCHIVE-WRITE/v1',account,region,a.bucket,a.encryptionKeyArn,
  a.transactionId,a.quoteDigest,a.preparationDigest,a.draft.sha256,a.draft.bytes,
  a.submission.sha256,a.submission.bytes,a.retainedDraftVersion??null,a.issuedAt,a.expiresAt]));
}

function authenticate(approval,trust,scope,now,mode='read'){
 const fields=['bucket','encryptionKeyArn','transactionId','quoteDigest','preparationDigest','draft','submission',
  'issuedAt','expiresAt','signature'];
 if(mode==='read')fields.push('submissionVerifiedAt');
 else if(approval&&Object.hasOwn(approval,'retainedDraftVersion'))fields.push('retainedDraftVersion');
 if(!exact(approval,fields)||!bucketName.test(scope.bucket)||!kmsArn.test(scope.encryptionKeyArn)||
  approval.bucket!==scope.bucket||approval.encryptionKeyArn!==scope.encryptionKeyArn||
  !digest.test(approval.quoteDigest)||!digest.test(approval.preparationDigest)||
  ![approval.issuedAt,approval.expiresAt].every(Number.isSafeInteger)||approval.issuedAt<0||
  !live(approval,now)||approval.expiresAt-approval.issuedAt>300_000||
  !Buffer.isBuffer(trust.publicKeyPem)||trust.publicKeyPem.length>8192||sha(trust.publicKeyPem)!==trust.expectedPublicKeySha256||
  typeof approval.signature!=='string'||!/^[A-Za-z0-9+/]{86}==(?![\s\S])/.test(approval.signature))
  throw Error('Untrusted or expired company archive '+mode+' authorization');
 if(mode==='read'&&(!Number.isSafeInteger(approval.submissionVerifiedAt)||approval.submissionVerifiedAt<=0||
   approval.submissionVerifiedAt>approval.issuedAt))throw Error('Invalid archive submission verification time');
 if(mode==='write'&&Object.hasOwn(approval,'retainedDraftVersion')&&!validVersion(approval.retainedDraftVersion))
  throw Error('Invalid independently reconciled draft version');
 gasReference(approval.transactionId);
 for(const reference of [approval.draft,approval.submission])
  if(!exact(reference,mode==='read'?['versionId','sha256','bytes']:['sha256','bytes'])||
   (mode==='read'&&!validVersion(reference.versionId))||typeof reference.sha256!=='string'||
   !digest.test(reference.sha256)||!Number.isInteger(reference.bytes)||reference.bytes<1||reference.bytes>maximumBytes)
   throw Error('Invalid exact company archive object scope');
 const signed=mode==='read'?companyBundleArchiveAuthorizationBytes(approval):companyBundleArchiveWriteAuthorizationBytes(approval);
 const key=createPublicKey(trust.publicKeyPem);
 const signature=Buffer.from(approval.signature,'base64');
 if(key.asymmetricKeyType!=='ed25519'||signature.length!==64||signature.toString('base64')!==approval.signature||
  !verify(null,signed,key,signature))throw Error('Invalid company archive '+mode+' signature');
 return sha(Buffer.concat([signed,signature]));
}

export async function readExactPrivateArchiveVersion(client,scope,key,reference){
 const signal=AbortSignal.timeout(5000);
 const result=await client.send(new GetObjectCommand({Bucket:scope.bucket,ExpectedBucketOwner:account,Key:key,
  VersionId:reference.versionId,ChecksumMode:'ENABLED'}),{abortSignal:signal});
 const body=result.Body;
 let resultBytes;
 const abort=()=>body?.destroy?.();
 try{
  if(result.$metadata?.httpStatusCode!==200||result.VersionId!==reference.versionId||result.ContentLength!==reference.bytes||
   result.ContentType!=='application/json'||result.ContentEncoding!==undefined||result.ContentRange!==undefined||
   result.ServerSideEncryption!=='aws:kms'||result.SSEKMSKeyId!==scope.encryptionKeyArn||result.BucketKeyEnabled===true||
   result.ChecksumType!=='FULL_OBJECT'||result.ChecksumSHA256!==checksum(reference)||
   !body||typeof body[Symbol.asyncIterator]!=='function')throw Error('Company archive version, encryption or checksum metadata differs');
  resultBytes=Buffer.alloc(reference.bytes);
  let loaded=0;
  signal.addEventListener('abort',abort,{once:true});
  signal.throwIfAborted();
  for await(const chunk of body){
   signal.throwIfAborted();
   if(!(chunk instanceof Uint8Array)||loaded+chunk.length>resultBytes.length)throw Error('Company archive exceeds its signed length');
   resultBytes.set(chunk,loaded);
   loaded+=chunk.length;
  }
  signal.throwIfAborted();
  if(loaded!==resultBytes.length||sha(resultBytes)!==reference.sha256)throw Error('Company archive content differs from signed SHA-256');
  return resultBytes;
 }catch(error){resultBytes?.fill(0);throw error;}
 finally{signal.removeEventListener('abort',abort);body?.destroy?.();}
}

/** Private, read-only archive verification. Scope and verification key come
 * from the approved runtime configuration. Returned output contains no raw bytes. */
export async function verifyVersionedCompanyBaseBundleSubmission(input,options={}){
 const approval=structuredClone(input.approval);
 const scope={bucket:input.scope.bucket,encryptionKeyArn:input.scope.encryptionKeyArn};
 const clock=options.clock??Date.now;
 const authorizationDigest=authenticate(approval,input.trust,scope,clock());
 const client=options.client??new S3Client({region,maxAttempts:2,ignoreConfiguredEndpointUrls:true});
 const directory=prefix+gasDigest(approval.transactionId)+'/';
 let draftBytes,archiveBytes;
 try{
  draftBytes=await readExactPrivateArchiveVersion(client,scope,directory+'draft.json',approval.draft);
  if(!live(approval,clock()))throw Error('Company archive read authorization expired');
  archiveBytes=await readExactPrivateArchiveVersion(client,scope,directory+'signed.json',approval.submission);
  const now=clock();
  if(!live(approval,now))throw Error('Company archive read authorization expired');
  const verifiedSubmission=verifySignedCompanyBaseBundleSubmission({
   draftBytes,expectedDraftSha256:approval.draft.sha256,archiveBytes,expectedArchiveSha256:approval.submission.sha256,
  },()=>approval.submissionVerifiedAt);
  if(!sameReservation(verifiedSubmission,approval))throw Error('Verified company archive differs from the authorized reservation');
  return {status:'VERSIONED_COMPANY_BUNDLE_ARCHIVE_VERIFIED',authorizationDigest,verifiedSubmission,
   submissionVerifiedAt:approval.submissionVerifiedAt,
   readOnly:true,ledgerPosted:false,broadcastAuthorized:false,submitted:false};
 }finally{
  draftBytes?.fill(0);archiveBytes?.fill(0);
  if(!options.client)client.destroy();
 }
}

export async function writeExactPrivateArchiveVersion(client,scope,key,bytes,reference){
 const sha256=checksum(reference);
 const result=await client.send(new PutObjectCommand({Bucket:scope.bucket,Key:key,ExpectedBucketOwner:account,
  Body:bytes,ContentLength:reference.bytes,ContentType:'application/json',IfNoneMatch:'*',
  ServerSideEncryption:'aws:kms',SSEKMSKeyId:scope.encryptionKeyArn,BucketKeyEnabled:false,
  ChecksumAlgorithm:'SHA256',ChecksumSHA256:sha256}),{abortSignal:AbortSignal.timeout(5000)});
 if(result.$metadata?.httpStatusCode!==200||!validVersion(result.VersionId)||result.ServerSideEncryption!=='aws:kms'||
  result.SSEKMSKeyId!==scope.encryptionKeyArn||result.BucketKeyEnabled===true||
  result.ChecksumType!=='FULL_OBJECT'||result.ChecksumSHA256!==sha256)throw Error('Company archive write response could not be verified');
 return {...reference,versionId:result.VersionId};
}

/** Write the two exact private JSON objects under a distinct signed authorization.
 * Conditional PUT and single-attempt transport preserve state on ambiguous replies. */
export async function storeVersionedCompanyBaseBundleArchive(input,options={}){
 const approval=structuredClone(input.approval);
 const scope={bucket:input.scope.bucket,encryptionKeyArn:input.scope.encryptionKeyArn};
 const clock=options.clock??Date.now,now=clock();
 const authorizationDigest=authenticate(approval,input.trust,scope,now,'write');
 const files=[['draft','draft.json',input.draftBytes],['submission','signed.json',input.archiveBytes]];
 for(const [role,,bytes] of files)
  if(!Buffer.isBuffer(bytes)||bytes.length!==approval[role].bytes||sha(bytes)!==approval[role].sha256)
   throw Error('Company archive write input differs from the signed bytes');
 // Copy both before awaiting service I/O so caller mutation cannot change an approved upload.
 const copies=files.map(([role,name,bytes])=>[role,name,Buffer.from(bytes)]);
 const directory=prefix+gasDigest(approval.transactionId)+'/';
 const completed=approval.retainedDraftVersion===undefined?{}:{draft:{...approval.draft,versionId:approval.retainedDraftVersion}};
 const flags={ledgerPosted:false,broadcastAuthorized:false,submitted:false};
 let client;
 try{
  const verified=verifySignedCompanyBaseBundleSubmission({
   draftBytes:copies[0][2],expectedDraftSha256:approval.draft.sha256,
   archiveBytes:copies[1][2],expectedArchiveSha256:approval.submission.sha256,
  },()=>now);
  if(!sameReservation(verified,approval))throw Error('Company archive write differs from the authorized reservation');
  client=options.client??new S3Client({region,maxAttempts:1,ignoreConfiguredEndpointUrls:true});
  for(const [role,name,bytes] of copies){
   if(completed[role])continue;
   const at=clock();
   const seconds=Math.floor(at/1000);
   if(!live(approval,at)||seconds<=Number(verified.validAfter)||seconds>=Number(verified.validUntil)){
    if(Object.keys(completed).length===0)throw Error('Company archive write authorization expired');
    return {status:'COMPANY_ARCHIVE_WRITE_RECONCILIATION_REQUIRED',authorizationDigest,completed,uncertainObject:null,...flags};
   }
   try{
    completed[role]=await writeExactPrivateArchiveVersion(client,scope,directory+name,bytes,approval[role]);
   }catch{
    return {status:'COMPANY_ARCHIVE_WRITE_RECONCILIATION_REQUIRED',authorizationDigest,completed,uncertainObject:role,...flags};
   }
  }
  return {status:'VERSIONED_COMPANY_BUNDLE_ARCHIVE_STORED',authorizationDigest,versions:completed,submissionVerifiedAt:now,...flags};
 }finally{
  for(const [,,bytes] of copies)bytes.fill(0);
  if(!options.client)client?.destroy();
 }
}
