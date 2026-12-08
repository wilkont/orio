import { createHash } from 'node:crypto';
import { chainAddress,chainHash,chainIdentifier,chainObject,chainQuantity,finalizedReceipt,requireChainSources } from './chain-evidence.ts';
import { observeFinalizedBaseBundleFees,readFinalizedBaseOuterFees } from './base-gas-reconciliation.ts';
import { gasDigest,gasUnits,reconcileGas,validateGasQuote } from './gas-policy.ts';
import type { GasCost,GasQuote } from './gas-policy.ts';
import type { ExpectedUserOperation } from './finalized-user-operation.ts';

type FeeReader=Parameters<typeof observeFinalizedBaseBundleFees>[0];
type CompanyBundleReader=FeeReader&{request(method:'eth_getTransactionByHash',params:unknown[]):Promise<unknown>};
const shaPattern=/^[a-f0-9]{64}(?![\s\S])/;
const word=(value:bigint)=>value.toString(16).padStart(64,'0');
const handleOpsSelector='0x765e827f';
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const zeroAddress='0x'+'0'.repeat(40);
interface CompanyBundleInput {
 quote:GasQuote;operation:ExpectedUserOperation;operationId:string;relayerAddress:string;
 walletActionDigest:string;feeBasisDigest:string;bundleCalldataSha256:string;
}

export function bindCompanyBaseBundleQuote(walletActionDigest:string,feeBasisDigest:string,relayerAddress:string){
 if(!shaPattern.test(walletActionDigest)||!shaPattern.test(feeBasisDigest))throw Error('Invalid company Base fee basis digest');
 const relayer=chainAddress(relayerAddress);
 return gasDigest(['ORIO-BASE-WALLET-QUOTE/company-v1',walletActionDigest,feeBasisDigest,relayer]);
}

function validateCompanyBundle(input:CompanyBundleInput){
 const {quote,operation,operationId,walletActionDigest,feeBasisDigest,bundleCalldataSha256,relayerAddress}=input;
 const relayer=chainAddress(relayerAddress);
 validateGasQuote(quote,quote.estimatedAt);
 const planned=quote.operations[0];
 if(quote.chainId!=='8453'||operation.chainId!=='8453'||chainAddress(operation.entryPointAddress)!==entryPoint||
  !/^0x[a-f0-9]{64}(?![\s\S])/.test(operation.userOperationHash)||chainAddress(quote.ownerRef)!==chainAddress(operation.accountAddress)||
  quote.paymentMethod!=='PREPAID'||relayer===zeroAddress||relayer===entryPoint||relayer===chainAddress(operation.paymasterAddress)||
  chainAddress(operation.paymasterAddress)===zeroAddress||quote.operations.length!==1||
  planned?.operationId!==operationId||planned.l1DataFeeCapWei==='0'||
  !shaPattern.test(bundleCalldataSha256)||quote.actionDigest!==bindCompanyBaseBundleQuote(walletActionDigest,feeBasisDigest,relayer))
  throw Error('Finalized company bundle is outside the committed quote');
 return relayer;
}

async function readCompanyBundleTransaction(source:CompanyBundleReader,relayer:string,calldataSha256:string,
 expected:{transactionHash:string;blockHash:string;blockNumber:string}){
 const tx=chainObject(await source.request('eth_getTransactionByHash',[expected.transactionHash]));
 if(chainHash(tx.hash)!==expected.transactionHash||chainHash(tx.blockHash)!==expected.blockHash||
  chainQuantity(tx.blockNumber).toString()!==expected.blockNumber||tx.type!=='0x2'||chainQuantity(tx.chainId)!==8453n||
  chainAddress(tx.from)!==relayer||chainAddress(tx.to)!==entryPoint||chainQuantity(tx.value)!==0n)
  throw Error('Finalized company bundle transaction binding differs');
 const data=chainIdentifier(tx.input,/^0x(?:[a-f0-9]{2}){100,65536}$/);
 if(!data.startsWith(handleOpsSelector+word(64n)+word(BigInt(relayer))+word(1n))||
  createHash('sha256').update(Buffer.from(data.slice(2),'hex')).digest('hex')!==calldataSha256)
  throw Error('Company bundle beneficiary, operation count, or calldata differs');
 return data;
}

/** From the trusted release and submission archive, not the customer request.
 * The same company address must pay the chain and receive the EntryPoint reimbursement.
 * The result is for review and never closes a hold, posts ETH, or authorizes billing. */
export async function previewFinalizedCompanyBaseGas(first:CompanyBundleReader,second:CompanyBundleReader,input:CompanyBundleInput){
 const scope=structuredClone(input),relayer=validateCompanyBundle(scope);
 const {quote,operation,operationId,feeBasisDigest,bundleCalldataSha256}=scope;

 const fees=await observeFinalizedBaseBundleFees(first,second,operation,relayer);
 const {debit,outer}=fees;
 const includedAt=BigInt(outer.blockTimestamp);
 if(includedAt<BigInt(Math.floor(Date.parse(quote.estimatedAt)/1000))||
  includedAt>=BigInt(Math.floor(Date.parse(quote.expiresAt)/1000)))throw Error('Company bundle is outside quote validity');

 await Promise.all([first,second].map(source=>readCompanyBundleTransaction(source,relayer,bundleCalldataSha256,debit)));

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

/** A reverted enclosing transaction pays Base and rolls back all EntryPoint reimbursements.
 * Check the signed quote and nonce independently before proposing release of a customer's hold. */
export async function observeFinalizedCompanyOuterRevert(first:CompanyBundleReader,second:CompanyBundleReader,
 input:CompanyBundleInput&{expectedPaymasterRuntimeSha256:string;nonceCheckpoint?:{blockNumber:string;blockHash:string}}){
 const scope=structuredClone(input),relayer=validateCompanyBundle(scope);
 const {quote,operation,bundleCalldataSha256,expectedPaymasterRuntimeSha256}=scope;
 requireChainSources(first,second);
 const transactionHash=chainHash(operation.transactionHash);
 if(!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(operation.nonce)||BigInt(operation.nonce)>=(1n<<256n)||
  !shaPattern.test(expectedPaymasterRuntimeSha256))throw Error('Invalid archived UserOperation nonce or paymaster runtime digest');
 const expectedNonce=BigInt(operation.nonce);
 const expiry=BigInt(Math.floor(Date.parse(quote.expiresAt)/1000));
 const pin=scope.nonceCheckpoint;
 if(pin&&!/^[1-9][0-9]{0,19}(?![\s\S])/.test(pin.blockNumber))throw Error('Invalid pinned nonce checkpoint');
 const pinnedHash=pin?chainHash(pin.blockHash):undefined;
 const paymaster=chainAddress(operation.paymasterAddress);
 const checkPaymaster=async(source:CompanyBundleReader,blockHash:string)=>{
  const code=chainIdentifier(await source.request('eth_getCode',[paymaster,{blockHash,requireCanonical:true}]),
   /^0x(?:[a-f0-9]{2}){1,24576}$/);
  if(createHash('sha256').update(Buffer.from(code.slice(2),'hex')).digest('hex')!==expectedPaymasterRuntimeSha256)
   throw Error('Company paymaster runtime differs from the pinned release');
 };
 const read=async(source:CompanyBundleReader)=>{
  const snapshot=await finalizedReceipt(source,'8453',transactionHash,'0x0');
  const {receipt,blockHash,blockNumber}=snapshot;
  if(receipt.type!=='0x2'||chainAddress(receipt.from)!==relayer||chainAddress(receipt.to)!==entryPoint||
   !Array.isArray(receipt.logs)||receipt.logs.length!==0)throw Error('Invalid reverted company bundle receipt');
  const [outer,data]=await Promise.all([readFinalizedBaseOuterFees(source,snapshot),
   readCompanyBundleTransaction(source,relayer,bundleCalldataSha256,{transactionHash,blockHash,blockNumber}),
   checkPaymaster(source,blockHash)]);
  const bytes=Buffer.from(data.slice(10),'hex');
  const uintAt=(offset:number)=>{
   if(offset<0||offset+32>bytes.length)throw Error('Missing word in archived company bundle');
   return BigInt('0x'+bytes.subarray(offset,offset+32).toString('hex'));
  };
  // A single PackedUserOperation begins after the array length and element offset.
  const tuple=128;
  if(uintAt(96)!==32n||uintAt(tuple)!==BigInt(chainAddress(operation.accountAddress))||uintAt(tuple+32)!==expectedNonce)
   throw Error('Archived reverted bundle has a different sender or nonce');
  const paymasterOffset=uintAt(tuple+7*32);
  if(paymasterOffset<288n||paymasterOffset%32n!==0n||paymasterOffset>BigInt(bytes.length-tuple-32))
   throw Error('Invalid paymaster data offset in archived company bundle');
  const lengthAt=tuple+Number(paymasterOffset),paymasterAt=lengthAt+32;
  const paymasterLength=uintAt(lengthAt);
  if(paymasterLength<372n||paymasterLength>BigInt(bytes.length-paymasterAt)||
   '0x'+bytes.subarray(paymasterAt,paymasterAt+20).toString('hex')!==chainAddress(operation.paymasterAddress)||
   bytes.subarray(paymasterAt+52+32,paymasterAt+52+64).toString('hex')!==quote.digest||
   uintAt(paymasterAt+52+6*32)!==expiry)throw Error('Archived reverted bundle lacks the exact quoted paymaster permit');
  return {blockHash,blockNumber,outer};
 };
 const [a,b]=await Promise.all([read(first),read(second)]);
 if(gasDigest(a)!==gasDigest(b))throw Error('Base sources disagree on reverted company bundle fees');
 if(BigInt(a.outer.blockTimestamp)<BigInt(Math.floor(Date.parse(quote.estimatedAt)/1000)))
  throw Error('Reverted bundle predates the quote');

 const readers=[first,second] as const;
 const heads=await Promise.all(readers.map(async source=>chainObject(await source.request('eth_getBlockByNumber',['finalized',false]))));
 const heights=heads.map(head=>chainQuantity(head.number));
 const low=heights[0]!<heights[1]!?heights[0]!:heights[1]!;
 const checkpointNumber=pin?BigInt(pin.blockNumber):low;
 if(checkpointNumber>low)throw Error('Pinned nonce checkpoint is not finalized by both providers');
 const observeNonce=async(source:CompanyBundleReader,index:number)=>{
  const block=chainObject(await source.request('eth_getBlockByNumber',['0x'+checkpointNumber.toString(16),false]));
  const blockHash=chainHash(block.hash),number=chainQuantity(block.number),timestamp=chainQuantity(block.timestamp);
  if(number!==checkpointNumber||number<BigInt(a.blockNumber)||timestamp<BigInt(a.outer.blockTimestamp)||
   (pinnedHash!==undefined&&blockHash!==pinnedHash)||
   (number===heights[index]&&blockHash!==chainHash(heads[index]!.hash))||
   (number===BigInt(a.blockNumber)&&blockHash!==a.blockHash))throw Error('Finalized company nonce anchor differs');
  const checkpoint={blockHash,blockNumber:String(number),timestamp:String(timestamp)};
  if(timestamp<=expiry)return {...checkpoint,nonce:null};
  const [raw]=await Promise.all([source.request('eth_call',[{to:entryPoint,
   data:'0x35567e1a'+word(BigInt(chainAddress(operation.accountAddress)))+word(expectedNonce>>64n)},
  {blockHash,requireCanonical:true}]),checkPaymaster(source,blockHash)]);
  const nonce=chainIdentifier(raw,/^0x[a-f0-9]{64}$/);
  return {...checkpoint,nonce:String(BigInt(nonce))};
 };
 const [one,two]=await Promise.all([observeNonce(first,0),observeNonce(second,1)]);
 if(gasDigest(one)!==gasDigest(two))throw Error('Base sources disagree on the finalized company nonce');
 const nonceUnchanged=one.nonce===operation.nonce;
 const actualNetworkWei=String(gasUnits(a.outer.outerExecutionWei)+gasUnits(a.outer.outerL1Wei)+gasUnits(a.outer.outerOperatorWei));
 return {status:'FINALIZED_COMPANY_OUTER_REVERT_OBSERVED' as const,transactionHash,quoteDigest:quote.digest,
  operationHash:operation.userOperationHash,outerBlockHash:a.blockHash,
  includedAfterQuoteExpiry:BigInt(a.outer.blockTimestamp)>=expiry,nonceCheckpoint:one,nonceUnchanged,
  holdReleaseEvidence:nonceUnchanged?'NONCE_UNCHANGED_AFTER_EXPIRY':'REVIEW_REQUIRED',
  actualNetworkWei,outer:a.outer,entryPointDebitWei:'0',relayerNetChangeWei:'-'+actualNetworkWei,
  evidenceDigest:gasDigest({type:'ORIO-BASE-COMPANY-OUTER-REVERT/v1',transactionHash,quoteDigest:quote.digest,
   bundleCalldataSha256,expectedPaymasterRuntimeSha256,nonceCheckpoint:one,outer:a}),
  chargeAuthorized:false,ledgerPosted:false};
}
