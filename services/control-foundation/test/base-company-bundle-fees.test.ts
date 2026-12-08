import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bindCompanyBaseBundleQuote,observeFinalizedCompanyOuterRevert,previewFinalizedCompanyBaseGas } from '../src/base-company-bundle-fees.ts';
import { chainObject } from '../src/chain-evidence.ts';
import { quoteGas } from '../src/gas-policy.ts';
import { address,fixture,source,time } from './fixtures/base-final-fee.ts';

const hashData=(data:string)=>createHash('sha256').update(Buffer.from(data.slice(2),'hex')).digest('hex');
const word=(value:bigint)=>value.toString(16).padStart(64,'0');
const original=fixture();
const data=(beneficiary:string,count=1n)=>'0x765e827f'+word(64n)+word(BigInt(beneficiary))+word(count)+'ab'.repeat(64);
const bundledData=data(original.relayerAddress);
const approval={...original,quote:quoteGas({...original.quote,
 actionDigest:bindCompanyBaseBundleQuote(original.walletActionDigest,original.feeBasisDigest,original.relayerAddress)},
 original.quote.estimatedAt),bundleCalldataSha256:hashData(bundledData)};

function reader(label:string,txChanges:Record<string,unknown>={},options:Parameters<typeof source>[1]={}){
 const peer=source(label,{debit:1201,...options});
 return {sourceId:peer.sourceId,async request(method:string,params:unknown[]){
  if(method!=='eth_getTransactionByHash')return peer.request(method,params);
  assert.deepEqual(params,[original.operation.transactionHash]);
  return {hash:original.operation.transactionHash,blockHash:'0x'+'b'.repeat(64),blockNumber:'0xa',type:'0x2',
   chainId:'0x2105',from:original.relayerAddress,to:original.operation.entryPointAddress,
   value:'0x0',input:bundledData,...txChanges};
 }};
}

test('company-funded bundle bills only actual network fees and keeps EntryPoint reimbursement internal',async()=>{
 const result=await previewFinalizedCompanyBaseGas(reader('first'),reader('second'),approval);
 assert.equal(result.projection.status,'PROJECTED');
 assert.equal(result.projection.chargeUnits,'1120');
 assert.equal(result.projection.refundUnits,'1220');
 assert.deepEqual(result.treasury,{entryPointDecreaseWei:'1201',relayerReimbursementWei:'1201',
  relayerNetworkExpenseWei:'1120',relayerNetChangeWei:'81'});
 assert.equal(result.chargeAuthorized,false);
 assert.equal(result.ledgerPosted,false);
});

test('beneficiary, bundle, exact bytes, canonical transaction and a dedicated quote must match independently',async()=>{
 for(const change of [{input:data(address(33))},{input:data(original.relayerAddress,2n)},
  {input:bundledData.slice(0,-2)+'cd'}]){
  const input={...approval,bundleCalldataSha256:change.input===bundledData.slice(0,-2)+'cd'
   ?approval.bundleCalldataSha256:hashData(change.input)};
  await assert.rejects(previewFinalizedCompanyBaseGas(reader('first',change),reader('second',change),input),/beneficiary.*calldata/);
 }
 for(const change of [{from:address(33)},{blockHash:'0x'+'d'.repeat(64)},{value:'0x1'}])
  await assert.rejects(previewFinalizedCompanyBaseGas(reader('first'),reader('second',change),approval),/transaction binding/);
 await assert.rejects(previewFinalizedCompanyBaseGas(reader('first'),reader('second'),{
  ...approval,quote:original.quote,
 }),/committed quote/);
 await assert.rejects(previewFinalizedCompanyBaseGas(reader('first'),reader('second'),{
  ...approval,operation:{...approval.operation,paymasterAddress:address(0)},
 }),/committed quote/);
 await assert.rejects(previewFinalizedCompanyBaseGas(reader('first',{}, {shared:true}),reader('second'),approval),/Shared bundle/);
 await assert.rejects(previewFinalizedCompanyBaseGas(reader('first',{}, {time:time+60}),reader('second',{}, {time:time+60}),approval),
  /quote validity/);
});

test('an included revert or network fee above its quote does not make a customer charge eligible',async()=>{
 const failed=await previewFinalizedCompanyBaseGas(reader('first',{}, {reverted:true}),reader('second',{}, {reverted:true}),approval);
 assert.equal(failed.projection.chargeUnits,null);
 assert.ok(failed.projection.reasons.includes('FAILURE_POLICY_REQUIRES_APPROVAL'));
 const capped=await previewFinalizedCompanyBaseGas(reader('first',{}, {l1:301}),reader('second',{}, {l1:301}),approval);
 assert.equal(capped.projection.chargeUnits,null);
 assert.ok(capped.projection.reasons.includes('COMPONENT_CAP_EXCEEDED'));
});

test('late failed enclosing bundle reports company expense and requires a common post-expiry nonce before hold release',async()=>{
 const expiry=BigInt(Math.floor(Date.parse(approval.quote.expiresAt)/1000));
 const packed=(nonce:bigint,validUntil=expiry)=>{
  const permit=word(1n)+approval.quote.digest+word(2n)+word(2340n)+word(2340n)+word(expiry-60n)+word(validUntil)+word(1n);
  const paymaster=approval.operation.paymasterAddress.slice(2)+'00'.repeat(32)+permit+word(320n)+word(352n)+word(0n)+word(0n);
  const byteLength=paymaster.length/2;
  const paymasterTail=word(BigInt(byteLength))+paymaster.padEnd(Math.ceil(byteLength/32)*64,'0');
  return '0x765e827f'+word(64n)+word(BigInt(approval.relayerAddress))+word(1n)+word(32n)+
   word(BigInt(approval.operation.accountAddress))+word(nonce)+word(288n)+word(320n)+word(0n)+word(1n)+word(0n)+
   word(352n)+word(BigInt(352+paymasterTail.length/2))+word(0n)+word(0n)+paymasterTail+word(0n);
 };
 const calldata=packed(7n),code='0x6000',quoteScope={...approval,bundleCalldataSha256:hashData(calldata),
  expectedPaymasterRuntimeSha256:hashData(code)};
 const options={outerStatus:'0x0',logs:[],nonce:7n,finalizedTime:expiry+10n,spentAt:expiry+2n,paymasterCode:code};
 function reverted(label:string,change:Partial<typeof options>={},input=calldata){
  const config={...options,...change};
  const base=reader(label,{input},{time:Number(config.spentAt)});
  return {sourceId:base.sourceId,async request(method:string,params:unknown[]){
   if(method==='eth_getTransactionReceipt')return {...chainObject(await base.request(method,params)),status:config.outerStatus,logs:config.logs};
   if(method==='eth_getBlockByNumber'&&(params[0]==='0xb'||params[0]==='finalized')){
    return {number:'0xb',hash:'0x'+'e'.repeat(64),timestamp:'0x'+config.finalizedTime.toString(16)};
   }
   if(method==='eth_getCode'){
    assert.equal(params[0],approval.operation.paymasterAddress);
    return config.paymasterCode;
   }
   if(method==='eth_call'&&(params[0] as {to:string}).to===approval.operation.entryPointAddress){
    assert.deepEqual(params,[{to:approval.operation.entryPointAddress,
     data:'0x35567e1a'+word(BigInt(approval.operation.accountAddress))+word(0n)},
    {blockHash:'0x'+'e'.repeat(64),requireCanonical:true}]);
    return '0x'+word(config.nonce);
   }
   return base.request(method,params);
  }};
 }
 const observed=await observeFinalizedCompanyOuterRevert(reverted('one'),reverted('two'),quoteScope);
 assert.equal(observed.includedAfterQuoteExpiry,true);
 assert.equal(observed.actualNetworkWei,'1120');
 assert.equal(observed.entryPointDebitWei,'0');
 assert.equal(observed.relayerNetChangeWei,'-1120');
 assert.equal(observed.holdReleaseEvidence,'NONCE_UNCHANGED_AFTER_EXPIRY');
 assert.equal(observed.chargeAuthorized,false);
 assert.equal(observed.ledgerPosted,false);
 const early={spentAt:expiry-1n,finalizedTime:expiry};
 assert.equal((await observeFinalizedCompanyOuterRevert(reverted('one',early),reverted('two',early),quoteScope))
  .holdReleaseEvidence,'REVIEW_REQUIRED');
 const advanced={nonce:8n};
 assert.equal((await observeFinalizedCompanyOuterRevert(reverted('one',advanced),reverted('two',advanced),quoteScope))
  .holdReleaseEvidence,'REVIEW_REQUIRED');
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',advanced),reverted('two'),quoteScope),/disagree.*nonce/);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{outerStatus:'0x1'}),reverted('two'),quoteScope),/receipt mismatch/);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{paymasterCode:'0x6001'}),reverted('two'),quoteScope),
  /runtime differs/);
 const malformed=packed(7n,expiry+60n);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{},malformed),reverted('two',{},malformed),
  {...quoteScope,bundleCalldataSha256:hashData(malformed)}),/exact quoted paymaster permit/);
});
