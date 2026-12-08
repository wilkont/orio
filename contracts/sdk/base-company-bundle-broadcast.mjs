import {verifyCompanyBundleBroadcastApproval,validateCompanyBundleBroadcastReadiness}
 from '../../services/control-foundation/src/company-bundle-broadcast-approval.ts';
import {verifySignedCompanyBaseBundleSubmission} from './base-company-bundle-submission.mjs';

/** Rehearse the one-attempt transport contract through a disconnected adapter.
 * Both adapters belong to the test harness. No HTTP client is created here. */
export async function rehearseCompanyBaseBundleBroadcast(input,{clock=Date.now,claim,exchange}){
 if(typeof claim!=='function'||typeof exchange!=='function')throw Error('Company broadcast rehearsal requires explicit fixture adapters');
 const readiness=structuredClone(input.readiness),approval=structuredClone(input.approval);
 const trust={...input.trust,publicKeyPem:Buffer.from(input.trust.publicKeyPem)};
 const draftBytes=Buffer.from(input.draftBytes),archiveBytes=Buffer.from(input.archiveBytes);
 const start=clock();
 try{
  validateCompanyBundleBroadcastReadiness(readiness);
  const approvalDigest=verifyCompanyBundleBroadcastApproval(approval,trust,start);
  const archived=verifySignedCompanyBaseBundleSubmission({draftBytes,archiveBytes,
   expectedDraftSha256:input.expectedDraftSha256,expectedArchiveSha256:readiness.archiveSha256},()=>start);
  if(readiness.transactionId!==archived.transactionId||readiness.transactionHash!==archived.transactionHash||
   readiness.quoteDigest!==archived.quoteDigest||readiness.userOperationHash!==archived.userOperationHash||
   readiness.signedNativePayloadSha256!==archived.signedNativePayloadSha256||
   approval.transactionId!==archived.transactionId||approval.transactionHash!==archived.transactionHash||
   approval.archiveSha256!==archived.submissionArchiveSha256||approval.completionDigest!==readiness.completionDigest||
   approval.readinessDigest!==readiness.evidenceDigest||approval.issuedAt<readiness.observedAt||approval.expiresAt>readiness.expiresAt||
   approval.expiresAt>Number(archived.validUntil)*1000)
   throw Error('Company broadcast approval differs from the exact signed archive or readiness window');

  const attempt=await claim(structuredClone(readiness),structuredClone(approval),{...trust,publicKeyPem:Buffer.from(trust.publicKeyPem)});
  const claimedAt=Date.parse(attempt?.claimedAt),now=clock();
  if(attempt?.status!=='LOCAL_COMPANY_BUNDLE_BROADCAST_CLAIM_CONSUMED'||attempt.transactionId!==archived.transactionId||
   attempt.transactionHash!==archived.transactionHash||attempt.approvalDigest!==approvalDigest||
   attempt.readinessDigest!==readiness.evidenceDigest||attempt.expiresAt!==approval.expiresAt||
   attempt.broadcastAuthorized!==false||attempt.submitted!==false||!Number.isSafeInteger(claimedAt)||!Number.isSafeInteger(now)||
   claimedAt<approval.issuedAt||claimedAt>now||now<start||now>=approval.expiresAt)
   throw Error('Company broadcast claim is unverified or expired; reconcile the recorded transaction hash');

  try{
   const {signedTransaction}=JSON.parse(archiveBytes.toString('utf8'));
   const response=await exchange({jsonrpc:'2.0',id:1,method:'eth_sendRawTransaction',params:[signedTransaction]});
   if(response?.jsonrpc!=='2.0'||response.id!==1||Object.hasOwn(response,'error')||response.result!==archived.transactionHash)
    throw Error('Unexpected broadcast acknowledgment');
   const completedAt=clock();
   if(!Number.isSafeInteger(completedAt)||completedAt<now||completedAt>=approval.expiresAt)
    throw Error('Broadcast acknowledgment arrived outside its verification window');
  }catch{
   throw Error('Company broadcast outcome is uncertain; reconcile the recorded transaction hash');
  }
  return {status:'LOCAL_COMPANY_BUNDLE_BROADCAST_ACKNOWLEDGMENT_REHEARSED',transactionId:archived.transactionId,
   transactionHash:archived.transactionHash,approvalDigest,readinessDigest:readiness.evidenceDigest,
   broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
 }finally{
  archiveBytes.fill(0);
  draftBytes.fill(0);
 }
}
