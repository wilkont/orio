import {createHash} from 'node:crypto';
import {id,Transaction} from 'ethers';
import {verifyArchivedBaseWalletEnrollmentConsent} from './base-wallet-enrollment-gas.mjs';
import {readFinalizedBaseOuterFees} from '../../services/control-foundation/src/base-gas-reconciliation.ts';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedLog,finalizedReceipt,indexedAddress,requireChainSources}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest,gasUnits,reconcileGas} from '../../services/control-foundation/src/gas-policy.ts';

const topic=id('WalletEnrolled(address,address,address,bytes32)');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(x);

function verifiedArchive({archiveBytes,expectedArchiveDigest}){
 if(!Buffer.isBuffer(archiveBytes)||!archiveBytes.length||archiveBytes.length>32_768||
    !digest(expectedArchiveDigest)||sha(archiveBytes)!==expectedArchiveDigest)
  throw Error('Untrusted wallet enrollment archive');
 const archive=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(archiveBytes)));
 const {intent,quote,signature,signedTransaction,authorizationDigest,consentVerifiedAt}=archive;
 if(archive.schemaVersion!==1||Object.keys(archive).length!==7||!digest(authorizationDigest)||
    typeof signedTransaction!=='string'||signedTransaction.length>8194||!/^0x02(?:[0-9a-f]{2})+(?![\s\S])/.test(signedTransaction))
  throw Error('Invalid exact wallet enrollment archive');
 const authorization=verifyArchivedBaseWalletEnrollmentConsent({intent,quote,signature,now:consentVerifiedAt});
 const signed=Transaction.from(signedTransaction),operation=quote.operations[0];
 const {to,data}=intent.transaction;
 if(authorization.authorizationDigest!==authorizationDigest||signed.serialized!==signedTransaction||signed.type!==2||signed.chainId!==8453n||
    signed.to?.toLowerCase()!==to||signed.data!==data||signed.from?.toLowerCase()!==intent.relayer||signed.value!==0n||
    signed.accessList?.length!==0||signed.gasLimit!==gasUnits(operation.executionGasLimit)||
    signed.maxFeePerGas!==gasUnits(operation.maxFeePerGasWei)||signed.maxPriorityFeePerGas===null||
    signed.maxPriorityFeePerGas>signed.maxFeePerGas||!signed.hash)
  throw Error('Signed transaction differs from the guarded wallet deployment quote');
 return {intent,quote,authorizationDigest,consentVerifiedAt,signed};
}

export function baseWalletEnrollmentReceiptScope(input){
 const {intent,signed}=verifiedArchive(input);
 return {sender:intent.relayer,transactionHash:signed.hash,runtimeAddresses:[intent.transaction.to,intent.account]};
}

/** Prepare an immutable submission binding. This checks signed bytes but does not authorize or attempt broadcast. */
export function verifySignedBaseWalletEnrollmentSubmission(input){
 const {intent,quote,authorizationDigest,consentVerifiedAt,signed}=verifiedArchive(input);
 const {draftBytes,expectedDraftDigest,staged}=input;
 if(!Buffer.isBuffer(draftBytes)||!draftBytes.length||draftBytes.length>16_384||!digest(expectedDraftDigest)||
  sha(draftBytes)!==expectedDraftDigest)throw Error('Untrusted staged wallet enrollment signing draft');
 const {status,preparationDigest,nonceLocked,persistedForSigning,signed:wasSigned,submitted,financialExecutionEnabled,...draft}=
  chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(draftBytes)));
 if(status!=='UNSIGNED_BASE_WALLET_ENROLLMENT_RELAY_DRAFT'||
  [nonceLocked,persistedForSigning,wasSigned,submitted,financialExecutionEnabled].some(value=>value!==false)||
  preparationDigest!==gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-DRAFT/v1',draft])||
  staged?.status!=='LOCAL_BASE_WALLET_ENROLLMENT_DRAFT_STAGED'||staged.signingAuthorized!==false||
  staged.transactionId!==intent.transactionId||staged.relayer!==intent.relayer||staged.relayNonce!==String(signed.nonce)||
  staged.draftSha256!==expectedDraftDigest||staged.preparationDigest!==preparationDigest||staged.signingDigest!==draft.signingDigest||
  gasDigest(draft.intent)!==gasDigest(intent)||draft.quoteDigest!==quote.digest||draft.authorizationDigest!==authorizationDigest||
  draft.relayerNonce!==String(signed.nonce)||draft.unsignedType2!==signed.unsignedSerialized||draft.signingDigest!==signed.unsignedHash)
  throw Error('Signed wallet enrollment does not match the staged draft');
 const now=Date.parse(input.now);
 const checkpoint=BigInt(chainObject(draft.checkpoint).timestamp)*1000n;
 if(!Number.isSafeInteger(now)||new Date(now).toISOString()!==input.now||now<Date.parse(consentVerifiedAt)||
    BigInt(now)<checkpoint||BigInt(now)-checkpoint>60_000n||BigInt(now)>=BigInt(intent.validUntil)*1000n)
  throw Error('Wallet enrollment submission is outside the authorized time window');
 const binding={chainId:'8453',transactionId:intent.transactionId,ownerRef:intent.owner,account:intent.account,relayer:intent.relayer,
  relayNonce:String(signed.nonce),transactionHash:signed.hash,callDigest:intent.transaction.callDigest,quoteDigest:quote.digest,
  authorizationDigest,submissionArchiveSha256:input.expectedArchiveDigest,validUntil:intent.validUntil,
  draftSha256:expectedDraftDigest,preparationDigest,signingDigest:draft.signingDigest};
 return {status:'VERIFIED_BASE_NATIVE_WALLET_ENROLLMENT_SUBMISSION',...binding,
  bindingDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-SUBMISSION/v1',binding]),recorded:false,broadcastAuthorized:false,
  submitted:false,financialExecutionEnabled:false};
}

/** Verify one successful paid enrollment and project its gas costs. The operator retains the exact signed archive before relay. */
export async function verifyFinalizedBaseWalletEnrollment(input){
 return verifyFinalizedEnrollment(input,false);
}

/** A finalized revert is expense evidence for the company only. */
export async function verifyFinalizedBaseWalletEnrollmentFailure(input){
 return verifyFinalizedEnrollment(input,true);
}

async function verifyFinalizedEnrollment(input,failed){
 const {expectedArchiveDigest,first,second}=input;
 requireChainSources(first,second);
 if(first===second)throw Error('Two independent wallet enrollment providers are required');
 const {intent,quote,authorizationDigest,consentVerifiedAt,signed}=verifiedArchive(input);
 const {to,data}=intent.transaction,operation=quote.operations[0],hash=signed.hash;
 const observed=await Promise.all([first,second].map(async reader=>{
  const snapshot=await finalizedReceipt(reader,'8453',hash,failed?'0x0':'0x1'),receipt=snapshot.receipt;
  const transaction=chainObject(await reader.request('eth_getTransactionByHash',[hash]));
  if(chainHash(transaction.hash)!==hash||chainHash(transaction.blockHash)!==snapshot.blockHash||
     chainQuantity(transaction.blockNumber)!==BigInt(snapshot.blockNumber)||chainQuantity(transaction.transactionIndex)!==chainQuantity(receipt.transactionIndex)||
     chainAddress(receipt.from)!==intent.relayer||chainAddress(receipt.to)!==to||receipt.type!=='0x2'||transaction.type!=='0x2'||
     chainQuantity(transaction.chainId)!==8453n||chainAddress(transaction.from)!==intent.relayer||chainAddress(transaction.to)!==to||
     transaction.input!==data||chainQuantity(transaction.value)!==0n||chainQuantity(transaction.nonce)!==BigInt(signed.nonce)||
     chainQuantity(transaction.gas)!==signed.gasLimit||chainQuantity(transaction.maxFeePerGas)!==signed.maxFeePerGas||
     chainQuantity(transaction.maxPriorityFeePerGas)!==signed.maxPriorityFeePerGas||!Array.isArray(transaction.accessList)||transaction.accessList.length!==0)
   throw Error('Finalized wallet deployment differs from the retained signed transaction');
  if(!Array.isArray(receipt.logs)||receipt.logs.length>4096)throw Error('Invalid wallet deployment receipt logs');
  if(failed&&receipt.logs.length!==0)throw Error('A reverted wallet deployment cannot contain successful logs');
  const pin={blockHash:snapshot.blockHash,requireCanonical:true};
  const runtimeHash=async address=>{
   const code=await reader.request('eth_getCode',[address,pin]);
   if(typeof code!=='string'||code.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code))
    throw Error('Finalized wallet or factory runtime is unavailable');
   return sha(Buffer.from(code.slice(2),'hex'));
  };
  const [fees,factoryHash]=await Promise.all([readFinalizedBaseOuterFees(reader,snapshot),runtimeHash(to)]);
  const timestamp=BigInt(fees.blockTimestamp),total=BigInt(fees.outerExecutionWei)+BigInt(fees.outerL1Wei)+BigInt(fees.outerOperatorWei);
  const outsideQuoteDeadline=timestamp>=BigInt(intent.validUntil);
  const outsideQuotedFees=BigInt(fees.outerL1Wei)>gasUnits(operation.l1DataFeeCapWei)||
   BigInt(fees.outerOperatorWei)>gasUnits(operation.otherNetworkFeeCapWei)||total>gasUnits(quote.maximumNetworkWei);
  // A Base block commits seconds, while the retained consent records milliseconds.
  if(factoryHash!==intent.factoryRuntimeSha256||timestamp<BigInt(Math.floor(Date.parse(consentVerifiedAt)/1000))||
    BigInt(fees.outerGasUsed)>signed.gasLimit||BigInt(fees.outerEffectiveGasPriceWei)>signed.maxFeePerGas||
    (!failed&&(outsideQuoteDeadline||outsideQuotedFees)))
   throw Error('Finalized wallet creation differs from the authorized runtime, deadline, or gas limits');
  const position={...fees,blockHash:snapshot.blockHash,blockNumber:snapshot.blockNumber};
  if(failed)return {...position,outsideQuoteDeadline,outsideQuotedFees};
  const events=receipt.logs.map(chainObject).filter(log=>chainAddress(log.address)===to&&Array.isArray(log.topics)&&log.topics[0]===topic);
  if(events.length!==1)throw Error('Expected one finalized paid wallet creation event');
  const logIndex=String(chainQuantity(events[0].logIndex)),event=finalizedLog(snapshot,hash,logIndex);
  if(event.topics.length!==4||indexedAddress(event.topics[1])!==intent.account||indexedAddress(event.topics[2])!==intent.owner||
    indexedAddress(event.topics[3])!==intent.relayer||event.data!==intent.salt)
   throw Error('Finalized wallet creation event differs from the authorized enrollment');
  return {...position,logIndex,walletRuntimeSha256:await runtimeHash(intent.account)};
 }));
 const [a,b]=observed;
 if(gasDigest(a)!==gasDigest(b))throw Error('Finalized wallet enrollment providers disagree');
 const tag=failed?'ORIO-BASE-WALLET-ENROLLMENT-FAILURE/v1':'ORIO-BASE-WALLET-ENROLLMENT-RECEIPT/v1';
 const cost={operationId:operation.operationId,executionRef:`eip155:8453:tx:${hash}`,outcome:failed?'REVERT':'SUCCESS',
  executionWei:a.outerExecutionWei,l1DataWei:a.outerL1Wei,otherNetworkWei:a.outerOperatorWei,
  evidenceDigest:gasDigest([tag,expectedArchiveDigest,authorizationDigest,hash,a])};
 return {status:failed?'FINALIZED_BASE_WALLET_ENROLLMENT_FAILURE_OBSERVED':'FINALIZED_BASE_WALLET_ENROLLMENT_OBSERVED',
  chainId:'8453',transactionId:intent.transactionId,
  ownerRef:intent.owner,account:intent.account,transactionHash:hash,
  quoteDigest:quote.digest,authorizationDigest,submissionArchiveSha256:expectedArchiveDigest,receipt:a,cost,
  projection:failed?{customerCharged:false,chargeUnits:'0',refundUnits:quote.maximumPaymentUnits}:reconcileGas(quote,[cost]),
  chargeAuthorized:false,ledgerPosted:false,financialExecutionEnabled:false};
}
