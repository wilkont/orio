import {createHash,createPublicKey,verify} from 'node:crypto';
import {GetObjectCommand,S3Client} from '@aws-sdk/client-s3';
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

export function companyBundleArchiveAuthorizationBytes(a){
 return Buffer.from(JSON.stringify(['ORIO-COMPANY-BASE-ARCHIVE-READ/v1',account,region,a.bucket,a.encryptionKeyArn,
  a.transactionId,a.quoteDigest,a.preparationDigest,a.draft.versionId,a.draft.sha256,a.draft.bytes,
  a.submission.versionId,a.submission.sha256,a.submission.bytes,a.issuedAt,a.expiresAt]));
}

function authenticate(approval,trust,scope,now){
 if(!exact(approval,['bucket','encryptionKeyArn','transactionId','quoteDigest','preparationDigest','draft','submission',
  'issuedAt','expiresAt','signature'])||!bucketName.test(scope.bucket)||!kmsArn.test(scope.encryptionKeyArn)||
  approval.bucket!==scope.bucket||approval.encryptionKeyArn!==scope.encryptionKeyArn||
  !digest.test(approval.quoteDigest)||!digest.test(approval.preparationDigest)||
  ![approval.issuedAt,approval.expiresAt,now].every(Number.isSafeInteger)||approval.issuedAt<0||
  approval.issuedAt>now||approval.expiresAt<=now||approval.expiresAt-approval.issuedAt>300_000||
  !Buffer.isBuffer(trust.publicKeyPem)||trust.publicKeyPem.length>8192||sha(trust.publicKeyPem)!==trust.expectedPublicKeySha256||
  typeof approval.signature!=='string'||!/^[A-Za-z0-9+/]{86}==(?![\s\S])/.test(approval.signature))
  throw Error('Untrusted or expired company archive read authorization');
 gasReference(approval.transactionId);
 for(const reference of [approval.draft,approval.submission])
  if(!exact(reference,['versionId','sha256','bytes'])||typeof reference.versionId!=='string'||
   reference.versionId==='null'||!version.test(reference.versionId)||typeof reference.sha256!=='string'||
   !digest.test(reference.sha256)||!Number.isInteger(reference.bytes)||reference.bytes<1||reference.bytes>maximumBytes)
   throw Error('Invalid exact company archive object version');
 const signed=companyBundleArchiveAuthorizationBytes(approval),key=createPublicKey(trust.publicKeyPem);
 const signature=Buffer.from(approval.signature,'base64');
 if(key.asymmetricKeyType!=='ed25519'||signature.length!==64||signature.toString('base64')!==approval.signature||
  !verify(null,signed,key,signature))throw Error('Invalid company archive read signature');
 return sha(Buffer.concat([signed,signature]));
}

async function readVersion(client,scope,key,reference){
 const signal=AbortSignal.timeout(5000);
 const result=await client.send(new GetObjectCommand({Bucket:scope.bucket,ExpectedBucketOwner:account,Key:key,
  VersionId:reference.versionId,ChecksumMode:'ENABLED'}),{abortSignal:signal});
 const body=result.Body;
 let resultBytes;
 const abort=()=>body?.destroy?.();
 try{
  if(result.$metadata?.httpStatusCode!==200||result.VersionId!==reference.versionId||result.ContentLength!==reference.bytes||
   result.ContentType!=='application/json'||result.ContentEncoding!==undefined||result.ContentRange!==undefined||
   result.ServerSideEncryption!=='aws:kms'||result.SSEKMSKeyId!==scope.encryptionKeyArn||
   result.ChecksumType!=='FULL_OBJECT'||result.ChecksumSHA256!==Buffer.from(reference.sha256,'hex').toString('base64')||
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
  draftBytes=await readVersion(client,scope,directory+'draft.json',approval.draft);
  if(clock()>=approval.expiresAt)throw Error('Company archive read authorization expired');
  archiveBytes=await readVersion(client,scope,directory+'signed.json',approval.submission);
  const now=clock();
  if(!Number.isSafeInteger(now)||now<approval.issuedAt||now>=approval.expiresAt)throw Error('Company archive read authorization expired');
  const verifiedSubmission=verifySignedCompanyBaseBundleSubmission({
   draftBytes,expectedDraftSha256:approval.draft.sha256,archiveBytes,expectedArchiveSha256:approval.submission.sha256,
  },()=>now);
  if(verifiedSubmission.transactionId!==approval.transactionId||verifiedSubmission.quoteDigest!==approval.quoteDigest||
   verifiedSubmission.preparationDigest!==approval.preparationDigest)throw Error('Verified company archive differs from the authorized reservation');
  return {status:'VERSIONED_COMPANY_BUNDLE_ARCHIVE_VERIFIED',authorizationDigest,verifiedSubmission,
   readOnly:true,ledgerPosted:false,broadcastAuthorized:false,submitted:false};
 }finally{
  draftBytes?.fill(0);archiveBytes?.fill(0);
  if(!options.client)client.destroy();
 }
}
