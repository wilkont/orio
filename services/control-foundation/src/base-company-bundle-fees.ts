import { createHash } from 'node:crypto';
import { chainAddress,chainHash,chainIdentifier,chainObject,chainQuantity } from './chain-evidence.ts';
import { observeFinalizedBaseBundleFees } from './base-gas-reconciliation.ts';
import { bindBaseWalletFeeBasis } from './base-network-fees.ts';
import { gasDigest,gasUnits,reconcileGas,validateGasQuote } from './gas-policy.ts';
import type { GasCost,GasQuote } from './gas-policy.ts';
import type { ExpectedUserOperation } from './finalized-user-operation.ts';

type FeeReader=Parameters<typeof observeFinalizedBaseBundleFees>[0];
type CompanyBundleReader=FeeReader&{request(method:'eth_getTransactionByHash',params:unknown[]):Promise<unknown>};
const shaPattern=/^[a-f0-9]{64}(?![\s\S])/;
const word=(value:bigint)=>value.toString(16).padStart(64,'0');
const handleOpsSelector='0x765e827f';
const zeroAddress='0x'+'0'.repeat(40);

export function bindCompanyBaseBundleQuote(walletActionDigest:string,feeBasisDigest:string,relayerAddress:string){
 if(!shaPattern.test(feeBasisDigest))throw Error('Invalid company Base fee basis digest');
 const relayer=chainAddress(relayerAddress);
 return bindBaseWalletFeeBasis(walletActionDigest,gasDigest(['ORIO-COMPANY-BASE-BUNDLE/v1',feeBasisDigest,relayer]));
}

/** From the trusted release and submission archive, not the customer request.
 * The same company address must pay the chain and receive the EntryPoint reimbursement.
 * The result is for review and never closes a hold, posts ETH, or authorizes billing. */
export async function previewFinalizedCompanyBaseGas(first:CompanyBundleReader,second:CompanyBundleReader,input:{
 quote:GasQuote;operation:ExpectedUserOperation;operationId:string;relayerAddress:string;
 walletActionDigest:string;feeBasisDigest:string;bundleCalldataSha256:string;
}){
 const {quote,operation,operationId,walletActionDigest,feeBasisDigest,bundleCalldataSha256,relayerAddress}=structuredClone(input);
 const relayer=chainAddress(relayerAddress);
 validateGasQuote(quote,quote.estimatedAt);
 const planned=quote.operations[0];
 if(quote.chainId!=='8453'||chainAddress(quote.ownerRef)!==chainAddress(operation.accountAddress)||quote.paymentMethod!=='PREPAID'||
  chainAddress(operation.paymasterAddress)===zeroAddress||quote.operations.length!==1||
  planned?.operationId!==operationId||planned.l1DataFeeCapWei==='0'||
  !shaPattern.test(bundleCalldataSha256)||quote.actionDigest!==bindCompanyBaseBundleQuote(walletActionDigest,feeBasisDigest,relayer))
  throw Error('Finalized company bundle is outside the committed quote');

 const fees=await observeFinalizedBaseBundleFees(first,second,operation,relayer);
 const {debit,outer}=fees;
 const includedAt=BigInt(outer.blockTimestamp);
 if(includedAt<BigInt(Math.floor(Date.parse(quote.estimatedAt)/1000))||
  includedAt>=BigInt(Math.floor(Date.parse(quote.expiresAt)/1000)))throw Error('Company bundle is outside quote validity');

 await Promise.all([first,second].map(async source=>{
  const tx=chainObject(await source.request('eth_getTransactionByHash',[debit.transactionHash]));
  if(chainHash(tx.hash)!==debit.transactionHash||chainHash(tx.blockHash)!==debit.blockHash||
   chainQuantity(tx.blockNumber).toString()!==debit.blockNumber||tx.type!=='0x2'||chainQuantity(tx.chainId)!==8453n||
   chainAddress(tx.from)!==relayer||chainAddress(tx.to)!==debit.entryPointAddress||chainQuantity(tx.value)!==0n)
   throw Error('Finalized company bundle transaction binding differs');
  const data=chainIdentifier(tx.input,/^0x(?:[a-f0-9]{2}){100,65536}$/);
  // For handleOps, the top-level ABI head has the array offset and beneficiary.
  // The next word is the array length. The complete archived bytes must also match.
  if(!data.startsWith(handleOpsSelector+word(64n)+word(BigInt(relayer))+word(1n))||
   createHash('sha256').update(Buffer.from(data.slice(2),'hex')).digest('hex')!==bundleCalldataSha256)
   throw Error('Company bundle beneficiary, operation count, or calldata differs');
 }));

 const cost:GasCost={operationId,executionRef:debit.executionRef,outcome:debit.success?'SUCCESS':'REVERT',
  executionWei:outer.outerExecutionWei,l1DataWei:outer.outerL1Wei,otherNetworkWei:outer.outerOperatorWei,
  evidenceDigest:gasDigest({type:'ORIO-BASE-COMPANY-FINAL-FEE/v1',quoteDigest:quote.digest,relayer,feeBasisDigest,
   bundleCalldataSha256,debitDigest:debit.evidenceDigest,outer})};
 const projection=reconcileGas(quote,[cost]);
 return {status:'READ_ONLY_COMPANY_BASE_GAS_RECONCILIATION' as const,quoteDigest:quote.digest,eventRef:debit.eventRef,
  finalizedBlockHash:debit.blockHash,cost,
  treasury:{entryPointDecreaseWei:debit.entryPointDebitWei,relayerReimbursementWei:debit.entryPointDebitWei,
   relayerNetworkExpenseWei:fees.totalWei,
   relayerNetChangeWei:String(gasUnits(debit.entryPointDebitWei)-gasUnits(fees.totalWei))},
  projection:{...projection,status:projection.status==='SETTLED'?'PROJECTED':'REVIEW_REQUIRED'},
  chargeAuthorized:false,ledgerPosted:false};
}
