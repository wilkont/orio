import assert from 'node:assert/strict';
import test from 'node:test';
import { previewFinalizedBaseGas } from '../src/base-gas-reconciliation.ts';
import { bindBaseWalletFeeBasis } from '../src/base-network-fees.ts';
import { quoteGas } from '../src/gas-policy.ts';

const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const tx='0x'+'a'.repeat(64),block='0x'+'b'.repeat(64),userOp='0x'+'c'.repeat(64);
const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108',account=address(2),paymaster=address(3),relayer=address(4);
const event='0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const before='0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972';
const estimatedAt='2026-11-28T22:00:00.000Z',expiresAt='2026-11-28T22:01:00.000Z',binding='3'.repeat(64),fee='4'.repeat(64);
const hex=(n:number)=>'0x'+n.toString(16),word=(n:number)=>n.toString(16).padStart(64,'0');
function fixture(attribution:'SEPARATE'|'ENTRYPOINT_INCLUSIVE'='SEPARATE',l1Cap='300'){
 const quote=quoteGas({transactionId:'dedicated-base-transaction',ownerRef:account,chainId:'8453',action:'TRANSFER',
  actionDigest:bindBaseWalletFeeBasis(binding,fee),paymentAsset:'prepaid:USDC',paymentKind:'STABLECOIN',paymentMethod:'PREPAID',
  rate:{unitsNumerator:'1',weiDenominator:'1',evidenceDigest:'5'.repeat(64)},estimatedAt,expiresAt,
  operations:[{operationId:'op',callDigest:'6'.repeat(64),executionGasLimit:'200',maxFeePerGasWei:'10',
   l1DataFeeCapWei:attribution==='SEPARATE'?l1Cap:'0',otherNetworkFeeCapWei:attribution==='SEPARATE'?'40':'0'}]},estimatedAt);
 return {quote,operation:{chainId:'8453',entryPointAddress:entry,accountAddress:account,paymasterAddress:paymaster,
   nonce:'7',userOperationHash:userOp,transactionHash:tx,logIndex:'2'},operationId:'op',relayerAddress:relayer,
   attribution,feeBasisDigest:fee,walletActionDigest:binding};
}
const time=Date.parse(estimatedAt)/1000;
function source(sourceId:string,opts:{shared?:boolean;l1?:number;operator?:number;from?:string;time?:number;debit?:number;reverted?:boolean}={}){
 const identity={transactionHash:tx,blockHash:block,blockNumber:'0xa',removed:false,address:entry};
 const log={...identity,logIndex:'0x2',topics:[event,userOp,'0x'+'0'.repeat(24)+account.slice(2),'0x'+'0'.repeat(24)+paymaster.slice(2)],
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
test('separate and EntryPoint-inclusive dedicated receipts preview fees and refunds without duplication',async()=>{
 const separate=await previewFinalizedBaseGas(source('one'),source('two'),fixture());
 assert.equal(separate.projection.status,'PROJECTED');
 assert.equal(separate.projection.actualNetworkWei,'820');
 assert.equal(separate.projection.chargeUnits,'820');
 assert.equal(separate.projection.refundUnits,'1520');
 assert.equal(separate.ledgerPosted,false);
 assert.equal(separate.chargeAuthorized,false);
 const inclusive=await previewFinalizedBaseGas(source('one'),source('two'),fixture('ENTRYPOINT_INCLUSIVE'));
 assert.equal(inclusive.projection.actualNetworkWei,'700');
 assert.equal(inclusive.cost.l1DataWei,'0');
 assert.equal(inclusive.cost.otherNetworkWei,'0');
 assert.equal(inclusive.projection.refundUnits,'1300');
 assert.deepEqual(separate,await previewFinalizedBaseGas(source('one'),source('two'),fixture()));
});
test('shared bundle, stale approval, changed relayer or basis, overlap and provider discrepancies reject',async()=>{
 const f=fixture();
 for(const [a,b,expected] of [
  [{shared:true},{shared:true},/Shared bundle/],
  [{time:time+60},{time:time+60},/validity window/],
  [{from:address(99)},{from:address(99)},/relayer/],
  [{debit:1001},{debit:1001},/overlaps/],
  [{},{l1:101},/disagree/],[{},{operator:21},/disagree/],
 ] as const)await assert.rejects(previewFinalizedBaseGas(source('one',a),source('two',b),f),expected);
 await assert.rejects(previewFinalizedBaseGas(source('one'),source('two'),{...f,feeBasisDigest:'8'.repeat(64)}),/quote/);
});
test('failed operations and above-cap costs never project a user debit or refund',async()=>{
 const reverted=await previewFinalizedBaseGas(source('one',{reverted:true}),source('two',{reverted:true}),fixture());
 assert.equal(reverted.projection.chargeUnits,null);
 assert.ok(reverted.projection.reasons.includes('FAILURE_POLICY_REQUIRES_APPROVAL'));
 const exceeded=await previewFinalizedBaseGas(source('one'),source('two'),fixture('SEPARATE','99'));
 assert.equal(exceeded.projection.refundUnits,null);
 assert.ok(exceeded.projection.reasons.includes('COMPONENT_CAP_EXCEEDED'));
});
