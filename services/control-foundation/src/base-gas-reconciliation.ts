import { chainAddress,chainHash,chainIdentifier,chainObject,chainQuantity,finalizedLog,finalizedReceipt,indexedAddress } from './chain-evidence.ts';
import type { ChainReader } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import { userOperationEventTopic,verifyFinalizedUserOperation } from './finalized-user-operation.ts';
import type { ExpectedUserOperation } from './finalized-user-operation.ts';
import { gasDigest,gasUnits,reconcileGas,validateGasQuote } from './gas-policy.ts';
import type { GasCost,GasQuote } from './gas-policy.ts';
import { bindBaseWalletFeeBasis } from './base-network-fees.ts';

type Reader=ChainReader&ReserveReader;
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const oracle='0x420000000000000000000000000000000000000f';
const hex=(v:bigint)=>'0x'+v.toString(16);

/** Call only with a snapshot from finalizedReceipt on this source. */
export async function readFinalizedBaseOuterFees(source:Reader,snapshot:Awaited<ReturnType<typeof finalizedReceipt>>){
 const {receipt}=snapshot;
 const used=chainQuantity(receipt.gasUsed),price=chainQuantity(receipt.effectiveGasPrice),l1=chainQuantity(receipt.l1Fee);
 if(used===0n||price===0n||used>100_000_000n)throw Error('Invalid outer fee evidence');
 const number=hex(BigInt(snapshot.blockNumber));
 const block=chainObject(await source.request('eth_getBlockByNumber',[number,false]));
 const observedTime=chainQuantity(block.timestamp);
 if(chainQuantity(block.number)!==BigInt(snapshot.blockNumber)||chainHash(block.hash)!==snapshot.blockHash||
  observedTime===0n)throw Error('Invalid finalized Base fee block');
 const raw=await source.request('eth_call',[{to:oracle,data:'0x275aedd2'+used.toString(16).padStart(64,'0')},
  {blockHash:snapshot.blockHash,requireCanonical:true}]);
 if(typeof raw!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(raw))throw Error('Missing finalized operator fee observation');
 const operator=BigInt(raw);
 if(receipt.operatorFee!==undefined&&chainQuantity(receipt.operatorFee)!==operator)throw Error('Outer operator fee evidence changed');
 return {outerExecutionWei:String(used*price),outerGasUsed:String(used),outerEffectiveGasPriceWei:String(price),
  outerL1Wei:String(l1),outerOperatorWei:String(operator),blockTimestamp:String(observedTime)};
}

/** Measure one direct, finalized Base bundle. This has no quote or authority to bill. */
export async function observeFinalizedBaseBundleFees(first:Reader,second:Reader,
 operation:ExpectedUserOperation,relayerAddress:string){
 const relayer=chainAddress(relayerAddress);
 if(operation.chainId!=='8453'||chainAddress(operation.entryPointAddress)!==entryPoint||
  relayer==='0x'+'0'.repeat(40)||relayer===entryPoint||relayer===chainAddress(operation.paymasterAddress))
  throw Error('Invalid scope for finalized Base bundle fees');
 const debit=await verifyFinalizedUserOperation(first,second,operation);
 const breakdown=async(source:Reader)=>{
  const snapshot=await finalizedReceipt(source,'8453',debit.transactionHash),receipt=snapshot.receipt;
  if(snapshot.blockHash!==debit.blockHash||snapshot.blockNumber!==debit.blockNumber||receipt.type!=='0x2'||
    chainAddress(receipt.to)!==entryPoint||chainAddress(receipt.from)!==relayer)
   throw Error('Outer receipt differs from admitted dedicated relayer transaction');
  const candidates=(receipt.logs as unknown[]).map(chainObject).filter(log=>chainAddress(log.address)===entryPoint&&
   Array.isArray(log.topics)&&log.topics.length>0&&chainHash(log.topics[0])===userOperationEventTopic);
  if(candidates.length!==1||chainQuantity(candidates[0]!.logIndex).toString()!==debit.logIndex)
   throw Error('Shared bundle cannot be attributed to a single customer');
  const final=finalizedLog(snapshot,debit.transactionHash,debit.logIndex);
  // Bind the second receipt read to the exact event seen by the first verifier.
  if(!Array.isArray(final.topics)||final.topics.length!==4||chainHash(final.topics[1])!==debit.userOperationHash||
    indexedAddress(final.topics[2])!==debit.accountAddress||indexedAddress(final.topics[3])!==debit.paymasterAddress||
    chainIdentifier(final.data,/^0x[0-9a-f]{256}$/)!=='0x'+[debit.nonce,debit.success?'1':'0',debit.entryPointDebitWei,debit.actualGasUsed]
     .map(word=>BigInt(word).toString(16).padStart(64,'0')).join(''))
   throw Error('Final EntryPoint event changed during reconciliation');
  return readFinalizedBaseOuterFees(source,snapshot);
 };
 const [a,b]=await Promise.all([breakdown(first),breakdown(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Base providers disagree on finalized outer fees');
 const totalWei=gasUnits(a.outerExecutionWei)+gasUnits(a.outerL1Wei)+gasUnits(a.outerOperatorWei);
 const debitWei=gasUnits(debit.entryPointDebitWei);
 return {debit,outer:a,totalWei:String(totalWei),entryPointDebitMinusOuterWei:String(debitWei-totalWei)};
}

/** Read-only accounting proposal; sources and quote binding must be the
 * durable release/reservation records. No customer charge or ledger write. */
export async function previewFinalizedBaseGas(first:Reader,second:Reader,input:{
 quote:GasQuote;operation:ExpectedUserOperation;operationId:string;relayerAddress:string;
 attribution:'SEPARATE'|'ENTRYPOINT_INCLUSIVE';feeBasisDigest:string;walletActionDigest:string;
}){
 const {quote,operation,operationId,attribution,feeBasisDigest,walletActionDigest}=structuredClone(input),relayer=chainAddress(input.relayerAddress);
 validateGasQuote(quote,quote.estimatedAt);
 const planned=quote.operations[0];
 if(quote.chainId!=='8453'||operation.chainId!=='8453'||chainAddress(operation.entryPointAddress)!==entryPoint||
  chainAddress(quote.ownerRef)!==chainAddress(operation.accountAddress)||quote.paymentMethod!=='PREPAID'||
  quote.operations.length!==1||planned?.operationId!==operationId||quote.actionDigest!==bindBaseWalletFeeBasis(walletActionDigest,feeBasisDigest)||
  relayer==='0x'+'0'.repeat(40)||relayer===entryPoint||relayer===chainAddress(operation.paymasterAddress)||
  (attribution==='ENTRYPOINT_INCLUSIVE'?(planned.l1DataFeeCapWei!=='0'||planned.otherNetworkFeeCapWei!=='0'):
   attribution!=='SEPARATE'||planned.l1DataFeeCapWei==='0'))
  throw Error('Receipt and attribution are outside the committed Base quote');
 const {debit,outer:a,totalWei}=await observeFinalizedBaseBundleFees(first,second,operation,relayer);
 const observedTime=BigInt(a.blockTimestamp);
 if(observedTime<BigInt(Math.floor(Date.parse(quote.estimatedAt)/1000))||
  observedTime>=BigInt(Math.floor(Date.parse(quote.expiresAt)/1000)))
  throw Error('Outer receipt is outside the authorized validity window');
 const attributedCap=attribution==='SEPARATE'?gasUnits(a.outerExecutionWei):gasUnits(totalWei);
 if(gasUnits(debit.entryPointDebitWei)>attributedCap)throw Error('EntryPoint debit overlaps or exceeds the observed network cost');
 const cost:GasCost={operationId,executionRef:debit.executionRef,outcome:debit.success?'SUCCESS':'REVERT',
  executionWei:debit.entryPointDebitWei,l1DataWei:attribution==='SEPARATE'?a.outerL1Wei:'0',
  otherNetworkWei:attribution==='SEPARATE'?a.outerOperatorWei:'0',
  evidenceDigest:gasDigest({type:'ORIO-BASE-FINAL-FEE/v1',quoteDigest:quote.digest,feeBasisDigest,attribution,relayer,
   debitDigest:debit.evidenceDigest,outerFees:a})};
 const projection=reconcileGas(quote,[cost]);
 return {status:'READ_ONLY_BASE_GAS_RECONCILIATION' as const,attribution,quoteDigest:quote.digest,eventRef:debit.eventRef,
  finalizedBlockHash:debit.blockHash,feeBasisDigest,outer:a,cost,
  projection:{...projection,status:projection.status==='SETTLED'?'PROJECTED':'REVIEW_REQUIRED'},
  chargeAuthorized:false,ledgerPosted:false};
}
