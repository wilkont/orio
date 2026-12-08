import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bindCompanyBaseBundleQuote,previewFinalizedCompanyBaseGas } from '../src/base-company-bundle-fees.ts';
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
