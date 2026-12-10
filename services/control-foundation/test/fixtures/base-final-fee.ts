import assert from 'node:assert/strict';
import { bindBaseWalletFeeBasis } from '../../src/base-network-fees.ts';
import { quoteGas } from '../../src/gas-policy.ts';

export const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const tx='0x'+'a'.repeat(64),block='0x'+'b'.repeat(64),userOp='0x'+'c'.repeat(64);
const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108',account=address(2),paymaster=address(3),relayer=address(4);
const event='0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const before='0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972';
const defaultEstimatedAt='2026-11-28T22:00:00.000Z',binding='3'.repeat(64),fee='4'.repeat(64);
const hex=(n:number)=>'0x'+n.toString(16),word=(n:number)=>n.toString(16).padStart(64,'0');
export function fixture(attribution:'SEPARATE'|'ENTRYPOINT_INCLUSIVE'='SEPARATE',l1Cap='300',estimateStart=Date.parse(defaultEstimatedAt)){
 const estimatedAt=new Date(estimateStart).toISOString(),expiresAt=new Date(estimateStart+60_000).toISOString();
 const quote=quoteGas({transactionId:'dedicated-base-transaction',ownerRef:account,chainId:'8453',action:'TRANSFER',
  actionDigest:bindBaseWalletFeeBasis(binding,fee),paymentAsset:'prepaid:USDC',paymentKind:'STABLECOIN',paymentMethod:'PREPAID',
  rate:{unitsNumerator:'1',weiDenominator:'1',evidenceDigest:'5'.repeat(64)},estimatedAt,expiresAt,
  operations:[{operationId:'op',callDigest:'6'.repeat(64),executionGasLimit:'200',maxFeePerGasWei:'10',
   l1DataFeeCapWei:attribution==='SEPARATE'?l1Cap:'0',otherNetworkFeeCapWei:attribution==='SEPARATE'?'40':'0'}]},estimatedAt);
 return {quote,operation:{chainId:'8453',entryPointAddress:entry,accountAddress:account,paymasterAddress:paymaster,
   nonce:'7',userOperationHash:userOp,transactionHash:tx,logIndex:'2'},operationId:'op',relayerAddress:relayer,
   attribution,feeBasisDigest:fee,walletActionDigest:binding};
}
export const time=Date.parse(defaultEstimatedAt)/1000;
export function packCompanyRevertBundle(input:ReturnType<typeof fixture>,validUntil?:bigint){
 const word=(value:bigint)=>value.toString(16).padStart(64,'0');
 const expiry=BigInt(Math.floor(Date.parse(input.quote.expiresAt)/1000));
 const plan=input.quote;
 const permit=word(1n)+plan.digest+word(2n)+word(BigInt(plan.maximumPaymentUnits))+word(BigInt(plan.maximumNetworkWei))+
  word(expiry-60n)+word(validUntil??expiry)+word(1n);
 const paymaster=input.operation.paymasterAddress.slice(2)+'00'.repeat(32)+permit+word(320n)+word(352n)+word(0n)+word(0n);
 const byteLength=paymaster.length/2;
 const paymasterTail=word(BigInt(byteLength))+paymaster.padEnd(Math.ceil(byteLength/32)*64,'0');
 return '0x765e827f'+word(64n)+word(BigInt(input.relayerAddress))+word(1n)+word(32n)+
  word(BigInt(input.operation.accountAddress))+word(BigInt(input.operation.nonce))+word(288n)+word(320n)+word(0n)+
  word(1n)+word(0n)+word(352n)+word(BigInt(352+paymasterTail.length/2))+word(0n)+word(0n)+paymasterTail+word(0n);
}
export function source(sourceId:string,opts:{shared?:boolean;l1?:number;operator?:number;from?:string;time?:number;debit?:number;reverted?:boolean;
 transactionHash?:string;userOperationHash?:string}={}){
 const identity={transactionHash:opts.transactionHash??tx,blockHash:block,blockNumber:'0xa',removed:false,address:entry};
 const log={...identity,logIndex:'0x2',topics:[event,opts.userOperationHash??userOp,'0x'+'0'.repeat(24)+account.slice(2),'0x'+'0'.repeat(24)+paymaster.slice(2)],
  data:'0x'+[7,opts.reverted?0:1,opts.debit??700,150].map(word).join('')};
 const logs=[{...identity,logIndex:'0x1',topics:[before],data:'0x'},log];
 if(opts.shared)logs.push({...log,logIndex:'0x3'});
 return {sourceId,async request(method:string,params:unknown[]){
  if(method==='eth_chainId')return '0x2105';
  if(method==='eth_getTransactionReceipt')return {...identity,logs,type:'0x2',status:'0x1',from:opts.from??relayer,to:entry,
   gasUsed:hex(200),effectiveGasPrice:hex(5),l1Fee:hex(opts.l1??100)};
  if(method==='eth_getBlockByNumber')return {number:params[0]==='finalized'?'0xb':'0xa',hash:params[0]==='finalized'?tx:block,
   timestamp:hex(opts.time??time+20)};
  assert.equal(method,'eth_call');
  assert.deepEqual(params,[{to:'0x420000000000000000000000000000000000000f',data:'0x275aedd2'+word(200)},
   {blockHash:block,requireCanonical:true}]);
  return '0x'+word(opts.operator??20);
 }};
}
