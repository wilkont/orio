import {createHash} from 'node:crypto';
import {GetPublicKeyCommand,SignCommand} from '@aws-sdk/client-kms';
import {Signature,Transaction,getBytes,recoverAddress} from 'ethers';
import {verifyWalletEnrollmentSigningApproval} from '../../services/control-foundation/src/wallet-enrollment-signing-approval.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {derSignature,publicAddress} from './aws-kms-gas-signer.mjs';
import {prepareBaseWalletEnrollmentSigningDraft} from './base-wallet-enrollment-preparation.mjs';
import {verifySignedBaseWalletEnrollmentSubmission} from './base-wallet-enrollment-receipt.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');

/** Rehearsal only. Requires injected fixture adapters and has no network signing or broadcast entry point. */
export async function rehearseProtectedWalletEnrollmentSigning(input,{clock=Date.now,claim,retainSubmission,createFixtureKmsClient}){
 if(typeof claim!=='function'||typeof retainSubmission!=='function'||typeof createFixtureKmsClient!=='function')
  throw Error('Wallet enrollment signing rehearsal requires fixture adapters');
 if(!Buffer.isBuffer(input.draftBytes)||!input.draftBytes.length||input.draftBytes.length>16_384||
  sha(input.draftBytes)!==input.expectedDraftDigest)throw Error('Untrusted wallet enrollment signing draft');
 const draftBytes=Buffer.from(input.draftBytes),options={...input.preparation,quote:structuredClone(input.preparation.quote)};
 const approval=structuredClone(input.approval),staged=structuredClone(input.staged),expectedDraftDigest=input.expectedDraftDigest;
 const trust={...input.trust,publicKeyPem:Buffer.from(input.trust.publicKeyPem)};
 let client,archiveBytes;
 try{
  const stored=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(draftBytes));
  const {status,nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled,preparationDigest,...draft}=stored;
  const {checkpoint,...original}=draft;
  const anchor=Number(checkpoint.timestamp)*1000;
  const expiry=Math.min(anchor+60_000,Number(stored.intent.validUntil)*1000);
  const validApproval=()=>verifyWalletEnrollmentSigningApproval(approval,trust,clock());
  const approvalDigest=validApproval();
  if(status!=='UNSIGNED_BASE_WALLET_ENROLLMENT_RELAY_DRAFT'||
   [nonceLocked,persistedForSigning,signed,submitted,financialExecutionEnabled].some(value=>value!==false)||
   gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-DRAFT/v1',draft])!==preparationDigest||
   staged?.status!=='LOCAL_BASE_WALLET_ENROLLMENT_DRAFT_STAGED'||staged.signingAuthorized!==false||
   staged.draftSha256!==expectedDraftDigest||staged.preparationDigest!==preparationDigest||
   staged.signingDigest!==stored.signingDigest||staged.transactionId!==stored.intent.transactionId||
   staged.relayer!==stored.intent.relayer||staged.relayNonce!==stored.relayerNonce||
   approval.transactionId!==staged.transactionId||approval.relayer!==staged.relayer||approval.quoteDigest!==stored.quoteDigest||
   approval.draftSha256!==expectedDraftDigest||approval.signingDigest!==stored.signingDigest||
   !Number.isSafeInteger(anchor)||!Number.isSafeInteger(expiry)||approval.issuedAt<anchor||approval.expiresAt>expiry)
   throw Error('Wallet enrollment approval does not match the exact staged draft');
  client=createFixtureKmsClient({region:'us-east-1',endpoint:'https://kms.us-east-1.amazonaws.com',maxAttempts:1,
   ignoreConfiguredEndpointUrls:true});
  let address;
  try{address=publicAddress(await client.send(new GetPublicKeyCommand({KeyId:approval.keyArn})),approval.keyArn).toLowerCase();}
  catch{throw Error('Wallet enrollment relayer KMS public key could not be verified');}
  if(address!==staged.relayer)throw Error('Wallet enrollment relayer KMS key does not match the draft');
  const fresh=await prepareBaseWalletEnrollmentSigningDraft({
   ...options,clock:()=>new Date(clock()).toISOString()});
  const latest=fresh.checkpoint;
  if(BigInt(latest.blockNumber)<BigInt(checkpoint.blockNumber)||BigInt(latest.timestamp)<BigInt(checkpoint.timestamp)||
    (latest.blockNumber===checkpoint.blockNumber&&latest.blockHash!==checkpoint.blockHash)||
    Object.entries(original).some(([name,value])=>gasDigest(fresh[name])!==gasDigest(value)))
   throw Error('Wallet enrollment signing draft changed during the live checks');
  validApproval();
  const taken=await claim(structuredClone(approval),{...trust,publicKeyPem:Buffer.from(trust.publicKeyPem)});
  const claimedAt=Date.parse(taken?.claimedAt),started=clock();
  if(taken?.status!=='LOCAL_WALLET_ENROLLMENT_SIGNING_CLAIM_CONSUMED'||taken.transactionId!==staged.transactionId||
   taken.approvalDigest!==approvalDigest||taken.signingDigest!==stored.signingDigest||taken.expiresAt!==approval.expiresAt||
   taken.signingAuthorized!==false||taken.broadcastAuthorized!==false||!Number.isSafeInteger(claimedAt)||
   !Number.isSafeInteger(started)||claimedAt<approval.issuedAt||claimedAt>started||started>=approval.expiresAt)
   throw Error('Wallet enrollment signing claim is unverified or expired');
  try{
   const result=await client.send(new SignCommand({KeyId:approval.keyArn,Message:getBytes(stored.signingDigest),
    MessageType:'DIGEST',SigningAlgorithm:'ECDSA_SHA_256'}));
   if(result?.KeyId!==approval.keyArn||result.SigningAlgorithm!=='ECDSA_SHA_256')throw Error('Unexpected KMS signing response');
   const {r,s}=derSignature(result.Signature);
   const signature=[27,28].map(v=>Signature.from({r,s,v})).find(value=>
    recoverAddress(stored.signingDigest,value).toLowerCase()===staged.relayer);
   const completedAt=clock();
   if(!signature||!Number.isSafeInteger(completedAt)||completedAt<started||completedAt>=approval.expiresAt)
    throw Error('Protected enrollment signature cannot be retained');
   const transaction=Transaction.from(stored.unsignedType2);
   transaction.signature=signature;
   const now=new Date(completedAt).toISOString();
   archiveBytes=Buffer.from(JSON.stringify({schemaVersion:1,intent:stored.intent,quote:options.quote,
    signature:options.signature,signedTransaction:transaction.serialized,authorizationDigest:stored.authorizationDigest,
    consentVerifiedAt:new Date(started).toISOString()}));
   const archiveSha256=sha(archiveBytes);
   const binding=verifySignedBaseWalletEnrollmentSubmission({archiveBytes,expectedArchiveDigest:archiveSha256,
    draftBytes,expectedDraftDigest,staged,now});
   const reportBytes=Buffer.from(JSON.stringify(binding));
   const retained=await retainSubmission(reportBytes,sha(reportBytes),{approvalDigest,completedAt:now,archiveBytes});
   if(retained?.status!=='LOCAL_BASE_WALLET_ENROLLMENT_SUBMISSION_BOUND'||retained.transactionId!==staged.transactionId||
    retained.approvalDigest!==approvalDigest||retained.archiveSha256!==archiveSha256||retained.bindingDigest!==binding.bindingDigest||
    retained.executionRef!=='eip155:8453:tx:'+binding.transactionHash||
    [retained.broadcastAuthorized,retained.submitted,retained.financialExecutionEnabled].some(value=>value!==false))
    throw Error('Signed wallet enrollment archive retention was not confirmed');
   return {status:'PROTECTED_WALLET_ENROLLMENT_SIGNATURE_REHEARSED',approvalDigest,archiveSha256,binding,
    broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
  }catch{throw Error('Wallet enrollment signing claim consumed; reconcile the signature before continuing');}
 }finally{
  draftBytes.fill(0);
  archiveBytes?.fill(0);
  client?.destroy?.();
 }
}
