import {createHash} from 'node:crypto';
import {id,Transaction} from 'ethers';
import {verifyArchivedBaseRecoveryConsent} from './base-wallet-recovery-relay.mjs';
import {readBaseWalletRecoveryEnrollment} from './base-wallet-recovery-status.mjs';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedLog,finalizedReceipt,requireChainSources}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest,gasUnits} from '../../services/control-foundation/src/gas-policy.ts';

const topic=id('OwnerRecovered(address,address,uint256)');
const feeOracle='0x420000000000000000000000000000000000000f';
const hex=n=>'0x'+BigInt(n).toString(16);
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const sha=b=>createHash('sha256').update(b).digest('hex');
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x);

/** Verify only successful guarded recovery receipts. This library never sends
 * signed bytes, posts gas, or classifies failed native transactions as billable. */
export async function verifyFinalizedBaseRecoveryRelay(input){
 return verifyFinalized(input,false);
}

/** Verify a reverted native relay for company-expense reconciliation only. */
export async function verifyFinalizedBaseRecoveryFailure(input){
 return verifyFinalized(input,true);
}

function verifiedRecoveryArchive(input){
 const {archiveBytes,expectedArchiveDigest}=input;
 if(!Buffer.isBuffer(archiveBytes)||!archiveBytes.length||archiveBytes.length>32_768||
  !digest(expectedArchiveDigest)||sha(archiveBytes)!==expectedArchiveDigest)
  throw Error('Untrusted recovery submission archive');
 const archive=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(archiveBytes)));
 const {intent,quote,signature,signedTransaction,authorizationDigest,consentVerifiedAt}=archive;
 if(archive.schemaVersion!==1||Object.keys(archive).length!==7||
  typeof signedTransaction!=='string'||signedTransaction.length>8194||
  !/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(signedTransaction)||!digest(authorizationDigest))
  throw Error('Invalid exact recovery submission archive');
 const wallet=readBaseWalletRecoveryEnrollment(input);
 const authorization=verifyArchivedBaseRecoveryConsent({intent,quote,signature,now:consentVerifiedAt});
 if(authorization.authorizationDigest!==authorizationDigest||wallet.account!==intent.account||
  wallet.contractSetDigest!==intent.contractSetDigest||input.expectedEnrollmentDigest!==intent.enrollmentDigest)
  throw Error('Recovery submission does not match archived enrollment and consent');
 const signed=Transaction.from(signedTransaction),operation=quote.operations[0];
 if(signed.serialized!==signedTransaction||signed.type!==2||signed.chainId!==8453n||signed.to?.toLowerCase()!==intent.account||
  signed.from?.toLowerCase()!==intent.relayer||signed.value!==0n||signed.data!==intent.data||signed.accessList?.length!==0||
  signed.gasLimit!==gasUnits(operation.executionGasLimit)||signed.maxFeePerGas!==gasUnits(operation.maxFeePerGasWei)||
  signed.maxPriorityFeePerGas===null||signed.maxPriorityFeePerGas>signed.maxFeePerGas||!signed.hash)
  throw Error('Signed transaction differs from the guarded recovery quote');
 return {intent,quote,authorization,authorizationDigest,consentVerifiedAt,wallet,signed};
}

export function baseWalletRecoveryReceiptScope(input){
 const {intent,signed}=verifiedRecoveryArchive(input);
 return {sender:intent.relayer,transactionHash:signed.hash,runtimeAddresses:[intent.account]};
}

async function verifyFinalized(input,failed){
 const {first,second,expectedArchiveDigest}=input;
 if(first===second)throw Error('Two independent recovery receipt providers are required');
 requireChainSources(first,second);
 const {intent,quote,authorization,authorizationDigest,consentVerifiedAt,wallet,signed}=verifiedRecoveryArchive(input);
 const operation=quote.operations[0];
 const hash=signed.hash;
 const peers=await Promise.allSettled([first,second].map(async reader=>{
  const seen=await finalizedReceipt(reader,'8453',hash,failed?'0x0':'0x1'),receipt=seen.receipt;
  const tx=chainObject(await reader.request('eth_getTransactionByHash',[hash]));
  if(chainHash(tx.hash)!==hash||chainHash(tx.blockHash)!==seen.blockHash||chainQuantity(tx.blockNumber)!==BigInt(seen.blockNumber)||
   chainQuantity(tx.transactionIndex)!==chainQuantity(receipt.transactionIndex)||
   chainAddress(receipt.from)!==intent.relayer||chainAddress(receipt.to)!==intent.account||receipt.type!=='0x2'||
   tx.type!=='0x2'||chainQuantity(tx.chainId)!==8453n||chainAddress(tx.from)!==intent.relayer||
   chainAddress(tx.to)!==intent.account||tx.input!==signed.data||chainQuantity(tx.value)!==0n||chainQuantity(tx.nonce)!==BigInt(signed.nonce)||
   chainQuantity(tx.gas)!==signed.gasLimit||chainQuantity(tx.maxFeePerGas)!==signed.maxFeePerGas||
   chainQuantity(tx.maxPriorityFeePerGas)!==signed.maxPriorityFeePerGas||!Array.isArray(tx.accessList)||tx.accessList.length!==0)
   throw Error('Finalized transaction does not match the privately retained guarded relay');
  const block=chainObject(await reader.request('eth_getBlockByNumber',[hex(seen.blockNumber),false]));
  const time=chainQuantity(block.timestamp);
  if(chainHash(block.hash)!==seen.blockHash||chainQuantity(block.number)!==BigInt(seen.blockNumber)||
   time<BigInt(intent.readyAt)||(!failed&&time>=BigInt(intent.validUntil))||time<BigInt(Math.floor(Date.parse(consentVerifiedAt)/1000)))
   throw Error('Finalized recovery occurred outside the authorized time window');
  const pin={blockHash:seen.blockHash,requireCanonical:true};
  const bytecode=await reader.request('eth_getCode',[intent.account,pin]);
  if(typeof bytecode!=='string'||bytecode.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(bytecode)||
   sha(Buffer.from(bytecode.slice(2),'hex'))!==wallet.walletRuntimeSha256)
   throw Error('Wallet runtime at recovery differs from the pinned enrollment');
  if(!Array.isArray(receipt.logs)||receipt.logs.length>4096)throw Error('Invalid recovery receipt logs');
  let transition;
  if(failed){
   if(receipt.logs.length!==0)throw Error('A reverted recovery receipt cannot contain successful event logs');
   transition={payer:intent.payer,customerChargeAllowed:false,outsideQuoteDeadline:time>=BigInt(intent.validUntil)};
  }else{
   const events=receipt.logs.map(chainObject).filter(l=>typeof l.address==='string'&&l.address.toLowerCase()===intent.account&&
    Array.isArray(l.topics)&&l.topics[0]===topic);
   if(events.length!==1)throw Error('Expected one finalized wallet owner recovery event');
   const logIndex=String(chainQuantity(events[0].logIndex)),event=finalizedLog(seen,hash,logIndex);
   if(event.topics.length!==3||event.topics[1]!=='0x'+word(intent.previousOwner)||event.topics[2]!=='0x'+word(intent.payer)||
    event.data!=='0x'+word(gasUnits(intent.ownerRevision)+1n))throw Error('Finalized recovery event changed the wrong owner or revision');
   transition={logIndex,previousOwner:intent.previousOwner,currentOwner:intent.payer,newRevision:String(gasUnits(intent.ownerRevision)+1n)};
  }
  const used=chainQuantity(receipt.gasUsed),price=chainQuantity(receipt.effectiveGasPrice),l1=chainQuantity(receipt.l1Fee);
  const op=await reader.request('eth_call',[{to:feeOracle,data:'0x275aedd2'+word(used)},pin]);
  if(typeof op!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(op))throw Error('Finalized recovery operator cost is unavailable');
  const operator=BigInt(op),execution=used*price,total=execution+l1+operator;
  const outsideQuotedFees=l1>gasUnits(operation.l1DataFeeCapWei)||operator>gasUnits(operation.otherNetworkFeeCapWei)||
   total>gasUnits(quote.maximumNetworkWei);
  if(used===0n||price===0n||used>signed.gasLimit||price>signed.maxFeePerGas||!failed&&outsideQuotedFees||
   receipt.operatorFee!==undefined&&chainQuantity(receipt.operatorFee)!==operator)
   throw Error('Finalized recovery gas exceeds quoted ceilings or disagrees with the receipt');
  return {blockNumber:seen.blockNumber,blockHash:seen.blockHash,timestamp:String(time),...transition,
   ...(failed?{outsideQuotedFees}:{}),
   executionWei:String(execution),l1DataWei:String(l1),otherNetworkWei:String(operator),networkWei:String(total)};
 }));
 const [a,b]=peers.map(result=>{if(result.status==='rejected')throw result.reason;return result.value;});
 if(gasDigest(a)!==gasDigest(b))throw Error('Finalized recovery receipt providers disagree');
 const evidenceDigest=gasDigest(['ORIO-BASE-GUARDED-RECOVERY-RECEIPT/v2',failed?'REVERT':'SUCCESS',expectedArchiveDigest,
  authorization.authorizationDigest,hash,a]);
 return {status:failed?'FINALIZED_GUARDED_BASE_RECOVERY_FAILURE_OBSERVED':'FINALIZED_GUARDED_BASE_RECOVERY_RELAY_OBSERVED',
  chainId:'8453',account:intent.account,
  transactionId:intent.transactionId,transactionHash:hash,authorizationDigest,quoteDigest:quote.digest,
  submissionArchiveSha256:expectedArchiveDigest,...a,
  cost:{operationId:intent.operationId,executionRef:`eip155:8453:tx:${hash}`,evidenceDigest,outcome:failed?'REVERT':'SUCCESS',
   executionWei:a.executionWei,l1DataWei:a.l1DataWei,otherNetworkWei:a.otherNetworkWei},
  ledgerPosted:false,financialExecutionEnabled:false};
}
