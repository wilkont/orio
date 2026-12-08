import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {readCompanyBundleSigningCompletion,readCompanyBundleSubmission} from '../../services/control-foundation/src/company-bundle-archive.ts';
import {verifySignedCompanyBaseBundleSubmission} from './base-company-bundle-submission.mjs';
import {observeCompanyBaseBundleLiquidity} from './base-company-bundle-liquidity.mjs';
import {verifyBaseWalletReadyForBundlerCheck} from './base-wallet-live-admission.mjs';

/** Prepare evidence for a separately authorized broadcaster. The private
 * archive is used only for signature checks and never sent to a provider. */
export async function verifyCompanyBaseBundleBroadcastReadiness(input,options={}){
 const {draftBytes,expectedDraftSha256,archiveBytes,expectedArchiveSha256,verifiedSubmissionBytes,
  completionBytes,expectedCompletionSha256,recorded,walletInput}=input;
 const receipt=structuredClone(recorded),context=structuredClone(walletInput);
 const clock=options.clock??Date.now,started=clock();
 const completion=readCompanyBundleSigningCompletion(completionBytes,expectedCompletionSha256);
 const retained=readCompanyBundleSubmission(verifiedSubmissionBytes,receipt.reportSha256,expectedArchiveSha256);
 if(receipt.status!=='LOCAL_COMPANY_BUNDLE_SUBMISSION_RECORDED'||receipt.broadcastAuthorized!==false||
  receipt.transactionId!==retained.binding.transactionId||receipt.transactionHash!==retained.transactionHash||
  receipt.archiveSha256!==retained.submissionArchiveSha256||receipt.completionDigest!==completion.completionDigest||
  completion.transactionId!==receipt.transactionId||completion.transactionHash!==receipt.transactionHash||
  completion.archiveSha256!==receipt.archiveSha256||completion.signingDigest!==retained.signingDigest||
  completion.signedNativePayloadSha256!==retained.signedNativePayloadSha256||completion.completedAt>started)
  throw Error('Company broadcast readiness lacks the exact committed archive and signing completion');
 const archived=verifySignedCompanyBaseBundleSubmission({draftBytes,expectedDraftSha256,archiveBytes,expectedArchiveSha256},()=>started);
 if(archived.bindingDigest!==retained.bindingDigest||archived.transactionId!==context.reservation.quote.transactionId||
  archived.quoteDigest!==context.reservation.quote.digest||archived.relayerNonce!==context.relayerNonce)
  throw Error('Company signed archive differs from the currently held operation');

 const [wallet,observed]=await Promise.all([
  verifyBaseWalletReadyForBundlerCheck({...context,clock},options.walletReaders),
  observeCompanyBaseBundleLiquidity(context,context.first,context.second,{clock,makeReaders:options.makeLiquidityReaders}),
 ]);
 const {draft,liquidity}=observed;
 if(draft.preparationDigest!==archived.preparationDigest||draft.signingDigest!==archived.signingDigest||
  draft.signedEnvelopeDigest!==archived.signedEnvelopeDigest||wallet.signedEnvelopeDigest!==archived.signedEnvelopeDigest||
  wallet.userOperationHash!==archived.userOperationHash||wallet.quoteDigest!==archived.quoteDigest||
  (wallet.blockNumber===liquidity.fee.blockNumber&&wallet.blockHash!==liquidity.fee.blockHash))
  throw Error('Fresh company wallet or relayer evidence differs from the signed archive');
 const now=clock(),expiresAt=Math.min(liquidity.expiresAt,(Number(wallet.blockTimestamp)+15)*1000,
  Number(draft.validUntil)*1000,Date.parse(context.reservation.quote.expiresAt));
 if(!Number.isSafeInteger(now)||now<started||now>=expiresAt)
  throw Error('Company wallet or relayer evidence expired before broadcast handoff');
 const facts={chainId:'8453',transactionId:archived.transactionId,transactionHash:archived.transactionHash,
  quoteDigest:archived.quoteDigest,userOperationHash:archived.userOperationHash,signedNativePayloadSha256:archived.signedNativePayloadSha256,
  archiveSha256:receipt.archiveSha256,completionDigest:completion.completionDigest,walletEvidenceDigest:wallet.digest,
  liquidityEvidenceDigest:liquidity.evidenceDigest,observedAt:now,expiresAt};
 return {...facts,evidenceDigest:gasDigest(['ORIO-COMPANY-BASE-BROADCAST-READINESS/v1',facts]),
  status:'COMPANY_BASE_BROADCAST_PREREQUISITES_OBSERVED',entryPointValidationVerified:false,
  nonceLockedOnChain:false,broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
}
