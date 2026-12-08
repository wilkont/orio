import {createHash} from 'node:crypto';
import {GetPublicKeyCommand,SignCommand} from '@aws-sdk/client-kms';
import {Signature,getBytes,recoverAddress} from 'ethers';
import {verifyCompanyBundleSigningApproval} from '../../services/control-foundation/src/company-bundle-signing-approval.ts';
import {companyBundleCompletionDigest} from '../../services/control-foundation/src/company-bundle-archive.ts';
import {derSignature,publicAddress} from './aws-kms-gas-signer.mjs';
import {parseUnsignedCompanyBaseBundle} from './base-company-bundle-submission.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');

/** Disconnected rehearsal of the protected broker. There is no default KMS
 * client or live authority in this entry point. Callers retain archive bytes privately. */
export async function rehearseProtectedCompanyBundleSigning(input,{clock=Date.now,claim,createFixtureKmsClient}){
 if(typeof claim!=='function'||typeof createFixtureKmsClient!=='function')throw Error('Company signing rehearsal requires scoped fixture adapters');
 const approval=structuredClone(input.approval);
 const trust={...input.trust,publicKeyPem:Buffer.from(input.trust.publicKeyPem)};
 const draftBytes=Buffer.from(input.draftBytes);
 let client;
 try{
  const {binding,tx,preparationDigest}=parseUnsignedCompanyBaseBundle(draftBytes,input.expectedDraftSha256);
  const approved=verifyCompanyBundleSigningApproval(approval,trust,clock());
  if(approval.transactionId!==binding.transactionId||approval.quoteDigest!==binding.quoteDigest||
   approval.draftSha256!==input.expectedDraftSha256||approval.signingDigest!==binding.signingDigest||
   approval.relayer!==binding.relayer||approval.expiresAt>Number(binding.validUntil)*1000)
    throw Error('Detached company signing approval is for a different draft');
  client=createFixtureKmsClient({region:'us-east-1',endpoint:'https://kms.us-east-1.amazonaws.com',maxAttempts:1,
   ignoreConfiguredEndpointUrls:true});
  let address;
  try{address=publicAddress(await client.send(new GetPublicKeyCommand({KeyId:approval.keyArn})),approval.keyArn).toLowerCase();}
  catch{throw Error('Company relayer KMS public key could not be verified');}
  if(address!==binding.relayer)throw Error('Company relayer KMS public key does not match the approved relayer');
  verifyCompanyBundleSigningApproval(approval,trust,clock());
  const taken=await claim(structuredClone(approval),{...trust,publicKeyPem:Buffer.from(trust.publicKeyPem)});
  const claimedAt=Date.parse(taken?.claimedAt),latest=clock();
  if(taken?.status!=='LOCAL_COMPANY_BUNDLE_SIGNING_CLAIM_CONSUMED'||taken.transactionId!==binding.transactionId||
   taken.approvalDigest!==approved||taken.signingDigest!==binding.signingDigest||
   taken.liquidityEvidenceDigest!==approval.liquidityEvidenceDigest||taken.expiresAt!==approval.expiresAt||
   taken.signingAuthorized!==false||taken.broadcastAuthorized!==false||
   !Number.isSafeInteger(claimedAt)||!Number.isSafeInteger(latest)||claimedAt<approval.issuedAt||claimedAt>latest||
   latest>=approval.expiresAt||BigInt(Math.floor(latest/1000))<=BigInt(binding.validAfter))
    throw Error('Company signing claim is unverified or expired');
  try{
   const result=await client.send(new SignCommand({KeyId:approval.keyArn,Message:getBytes(binding.signingDigest),
    MessageType:'DIGEST',SigningAlgorithm:'ECDSA_SHA_256'}));
   if(result?.KeyId!==approval.keyArn||result.SigningAlgorithm!=='ECDSA_SHA_256')throw Error('Unexpected KMS signing response');
   const {r,s}=derSignature(result.Signature);
   const signature=[27,28].map(v=>Signature.from({r,s,v})).find(value=>
    recoverAddress(binding.signingDigest,value).toLowerCase()===binding.relayer);
   if(!signature)throw Error('Signature does not match the protected relayer');
   const completedAt=clock();
   if(!Number.isSafeInteger(completedAt)||completedAt<latest||completedAt>=approval.expiresAt)throw Error('Signing deadline reached');
   tx.signature=signature;
   const signedTransaction=tx.serialized;
   const archiveBytes=Buffer.from(JSON.stringify({schemaVersion:1,preparationDigest,signedTransaction}));
   const facts={transactionId:binding.transactionId,approvalDigest:approved,signingDigest:binding.signingDigest,
    archiveSha256:sha(archiveBytes),signedNativePayloadSha256:sha(Buffer.from(signedTransaction.slice(2),'hex')),
    transactionHash:tx.hash,completedAt};
   const flags={broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
   return {status:'PROTECTED_COMPANY_BUNDLE_SIGNATURE_REHEARSED',transactionHash:tx.hash,approvalDigest:approved,
    signingDigest:binding.signingDigest,archiveBytes,archiveSha256:facts.archiveSha256,completedAt,
    completion:{status:'LOCAL_COMPANY_BUNDLE_SIGNING_COMPLETION_PROVEN',...facts,
     completionDigest:companyBundleCompletionDigest(facts),...flags},...flags};
  }catch{throw Error('Company signing claim consumed; reconcile the signing outcome before taking further action');}
 }finally{
  draftBytes.fill(0);
  client?.destroy?.();
 }
}
