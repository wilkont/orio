import {createHash} from 'node:crypto';
import {Transaction} from 'ethers';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';
import {chainObject} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyArchivedBaseRecoveryConsent} from './base-wallet-recovery-relay.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const stamp=(value)=>{
 const ms=Date.parse(value);
 if(!Number.isFinite(ms)||new Date(ms).toISOString()!==value)throw Error('Invalid recovery submission clock');
 return ms;
};
function pinned(bytes,digest,limit){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>limit||typeof digest!=='string'||
  !/^[0-9a-f]{64}(?![\s\S])/.test(digest)||sha(bytes)!==digest)throw Error('Untrusted recovery submission input bytes');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

/** Verify signed bytes privately against the immutable pre-signing record.
 * This does not create a signature or permit broadcast. */
export function verifySignedBaseRecoverySubmission(input){
 const draft=pinned(input.draftBytes,input.expectedDraftDigest,16_384);
 const archive=pinned(input.archiveBytes,input.expectedArchiveDigest,32_768);
 const {status,preparationDigest,liveFeeEvidenceIsFinalized,nonceLocked,persistedForSigning,signed,submitted,
  financialExecutionEnabled,...body}=draft;
 const {intent,quote,signature,signedTransaction,authorizationDigest,consentVerifiedAt}=archive;
 const o=input.staged;
 if(status!=='UNSIGNED_BASE_NATIVE_RECOVERY_RELAY_DRAFT'||[nonceLocked,persistedForSigning,signed,submitted,
   financialExecutionEnabled,liveFeeEvidenceIsFinalized].some(v=>v!==false)||!o||
  gasDigest(['ORIO-BASE-RECOVERY-DRAFT/v1',body])!==preparationDigest||
  o.status!=='LOCAL_BASE_RECOVERY_PREPARATION_RECORDED'||o.signingAuthorized!==false||
  o.draftSha256!==input.expectedDraftDigest||o.preparationDigest!==preparationDigest||o.signingDigest!==draft.signingDigest||
  !intent||o.transactionId!==intent.transactionId||o.relayer!==intent.relayer||o.relayerNonce!==draft.relayerNonce||
  gasDigest(body.intent)!==gasDigest(intent)||body.quoteDigest!==quote?.digest||body.authorizationDigest!==authorizationDigest||
  archive.schemaVersion!==1||Object.keys(archive).length!==7||typeof signedTransaction!=='string'||
  signedTransaction.length>8194||!/^0x02(?:[0-9a-f]{2})+(?![\s\S])/.test(signedTransaction))
  throw Error('Signed recovery archive differs from the immutable staged draft');
 const now=stamp(input.now),checkpoint=BigInt(body.checkpoint.timestamp)*1000n;
 if(now<stamp(consentVerifiedAt)||BigInt(now)<checkpoint||BigInt(now)-checkpoint>60_000n||BigInt(now)>=BigInt(intent.validUntil)*1000n)
  throw Error('Recovery submission checkpoint or payer consent has expired');
 const authorization=verifyArchivedBaseRecoveryConsent({intent,quote,signature,now:input.now});
 if(authorization.authorizationDigest!==authorizationDigest)throw Error('Recovery payer consent digest changed');
 const tx=Transaction.from(signedTransaction);
 if(tx.serialized!==signedTransaction||tx.type!==2||tx.chainId!==8453n||tx.from?.toLowerCase()!==intent.relayer||
  tx.to?.toLowerCase()!==intent.account||tx.value!==0n||tx.data!==intent.data||String(tx.nonce)!==draft.relayerNonce||
  tx.unsignedSerialized!==draft.unsignedType2||tx.unsignedHash!==draft.signingDigest||!tx.hash)
  throw Error('Signed recovery bytes are not the staged Base relay transaction');
 const binding={transactionId:intent.transactionId,relayer:intent.relayer,relayerNonce:String(tx.nonce),
  preparationDigest,draftSha256:input.expectedDraftDigest,signingDigest:tx.unsignedHash,
  signedPayloadSha256:sha(Buffer.from(signedTransaction.slice(2),'hex')),submissionArchiveSha256:input.expectedArchiveDigest,
  transactionHash:tx.hash,quoteDigest:quote.digest,authorizationDigest};
 return {status:'VERIFIED_BASE_NATIVE_RECOVERY_SUBMISSION',...binding,
  bindingDigest:gasDigest(['ORIO-BASE-RECOVERY-SUBMISSION/v1',binding]),recorded:false,
  broadcastAuthorized:false,submitted:false,financialExecutionEnabled:false};
}
