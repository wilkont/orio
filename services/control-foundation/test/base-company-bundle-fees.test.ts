import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { bindCompanyBaseBundleQuote,observeFinalizedCompanyOuterRevert,previewFinalizedCompanyBaseGas } from '../src/base-company-bundle-fees.ts';
import { chainObject } from '../src/chain-evidence.ts';
import { quoteGas } from '../src/gas-policy.ts';
import { address,fixture,packCompanyRevertBundle,source,time } from './fixtures/base-final-fee.ts';
import { hostedGasClosureApprovalBytes,hostedGasStager,prepareHostedGasClosureCommand,
 stageHostedGasClosureCommand } from '../src/base-gas-hosted-admission.ts';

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

test('hosted gas admission binds the exact published release, providers, runtime and company fee evidence',async()=>{
 const initial=await previewFinalizedCompanyBaseGas(reader('first'),reader('second'),approval);
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:[
  {role:'entry-point',address:approval.operation.entryPointAddress,runtimeSha256:hashData('0x6011')},
  {role:'paymaster',address:approval.operation.paymasterAddress,runtimeSha256:hashData('0x6022')},
 ]}));
 const key=generateKeyPairSync('ed25519');
 const publicKeyPem=Buffer.from(key.publicKey.export({type:'spki',format:'pem'}));
 const target={releaseDigest:'1'.repeat(64),contractSetDigest:createHash('sha256').update(runtimeManifest).digest('hex'),
  databaseResourceId:'db-ABCD1234',databaseHost:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',
  functionVersionArn:'arn:aws:lambda:us-east-1:720232346199:function:orio-base-gas-close-prod:5',
  codeSha256:'2'.repeat(64),policyDigest:'3'.repeat(64),firstProvider:'first',secondProvider:'second',settlementKind:'SUCCESS' as const};
 const now=(time+30)*1000;
 const body={...target,transactionId:approval.quote.transactionId,operationId:approval.operationId,
  transactionHash:approval.operation.transactionHash,executionRef:initial.cost.executionRef,quoteDigest:approval.quote.digest,
  evidenceDigest:initial.cost.evidenceDigest,signedPayloadDigest:'4'.repeat(64),issuedAt:now,expiresAt:now+60_000};
 const authorize=(fields=body)=>({...fields,signature:sign(null,hostedGasClosureApprovalBytes(fields),key.privateKey).toString('base64')});
 let observations=0;
 const peer=(label:string,wrongCode=false,reverted=false)=>{
  const underlying=reader(label,{}, {reverted});
  return {sourceId:label,async request(method:string,params:unknown[]){
   observations++;
   if(method!=='eth_getCode')return underlying.request(method,params);
   const [account,pin]=params;
   assert.deepEqual(pin,{blockHash:initial.finalizedBlockHash,requireCanonical:true});
   return account===approval.operation.entryPointAddress?'0x6011':wrongCode?'0x6023':'0x6022';
  }};
 };
 const request={first:peer('first'),second:peer('second'),receipt:approval,approval:authorize(),target,publicKeyPem,
  expectedTrustSha256:createHash('sha256').update(publicKeyPem).digest('hex'),runtimeManifest,clock:()=>now};
 for(const altered of [
  {...request,first:peer('wrong')},
  {...request,approval:authorize({...body,issuedAt:now-60_001,expiresAt:now-1})},
  {...request,target:{...target,functionVersionArn:target.functionVersionArn.replace(':5',':6')}},
  {...request,target:{...target,databaseHost:'orio-base-ledger-prod.unapproved.us-east-1.rds.amazonaws.com'}},
  {...request,target:{...target,policyDigest:'9'.repeat(64)}},
  {...request,runtimeManifest:Buffer.from('{}')},
 ])await assert.rejects(prepareHostedGasClosureCommand(altered),/Untrusted or expired/);
 assert.equal(observations,0);
 await assert.rejects(prepareHostedGasClosureCommand({...request,approval:{...authorize(),signature:Buffer.alloc(64).toString('base64')}}),
  /signature/);
 assert.equal(observations,0);
 await assert.rejects(prepareHostedGasClosureCommand({...request,approval:authorize({...body,evidenceDigest:'9'.repeat(64)})}),
  /eligible finalized evidence/);
 await assert.rejects(prepareHostedGasClosureCommand({...request,second:peer('second',true)}),/runtime differs/);
 let reads=0;
 await assert.rejects(prepareHostedGasClosureCommand({...request,clock:()=>reads++===0?now:body.expiresAt}),/expired during observation/);
 const verified=await prepareHostedGasClosureCommand(request);
 assert.equal(verified.login,'orio_base_gas_close_worker');
 assert.equal(verified.cost.executionWei,'1000');
 assert.equal(verified.treasury.relayerNetChangeWei,'81');
 assert.equal(verified.ledgerPosted,false);
 assert.equal(verified.nativeTransactionHash,body.transactionHash);
 assert.match(verified.approvalDigest,/^[a-f0-9]{64}$/);
 const statements:string[]=[];
 let login=hostedGasStager as string;
 const client={query:async(sql:string,params?:string[])=>{
  statements.push(sql);
  if(sql.includes('current_database'))return {rows:[{database:'orio_base_ledger',login,effective:login,tls:true,primary:true}]};
  if(sql.includes('stage_hosted_company_close')){
   assert.equal(params?.length,1);
   const message=JSON.parse(params![0]!);
   assert.equal(message.approvalDigest,verified.approvalDigest);
   assert.deepEqual(message.cost,verified.cost);
   assert.equal(message.entryPointDebitWei,'1201');
   assert.equal(message.networkExpenseWei,'1120');
   assert.equal(message.nativeTransactionHash,approval.operation.transactionHash);
   return {rows:[{digest:verified.approvalDigest}]};
  }
  return {rows:[]};
 },release(){}} as unknown as Pick<PoolClient,'query'|'release'>;
 const connect=async()=>client;
 await assert.rejects(stageHostedGasClosureCommand({...request,connect,approval:authorize({...body,quoteDigest:'9'.repeat(64)})}),
  /Untrusted or expired/);
 assert.equal(statements.length,0);
 login='orio_base_gas_close_worker';
 await assert.rejects(stageHostedGasClosureCommand({...request,connect}),/Unexpected hosted gas staging session/);
 assert.equal(statements.at(-1),'ROLLBACK');
 assert.ok(statements.every(sql=>!sql.includes('stage_hosted_company_close')));
 login=hostedGasStager;
 assert.deepEqual(await stageHostedGasClosureCommand({...request,connect}),{
  status:'HOSTED_BASE_GAS_COMMAND_STAGED',approvalDigest:verified.approvalDigest,ledgerPosted:false});
 assert.equal(statements.at(-1),'COMMIT');
 const inner=await previewFinalizedCompanyBaseGas(reader('first',{}, {reverted:true}),reader('second',{}, {reverted:true}),approval);
 const innerTarget={...target,settlementKind:'COMPANY_PAID_USEROP_REVERT' as const};
 const innerBody={...body,...innerTarget,evidenceDigest:inner.cost.evidenceDigest};
 const innerRequest={...request,first:peer('first',false,true),second:peer('second',false,true),target:innerTarget,
  approval:{...innerBody,signature:sign(null,hostedGasClosureApprovalBytes(innerBody),key.privateKey).toString('base64')}};
 const admitted=await prepareHostedGasClosureCommand(innerRequest);
 assert.equal(admitted.cost.outcome,'REVERT');
 assert.equal(admitted.treasury.entryPointDecreaseWei,'1201');
 assert.equal(admitted.treasury.relayerNetChangeWei,'81');
 await assert.rejects(prepareHostedGasClosureCommand({...request,first:innerRequest.first,second:innerRequest.second}),/eligible finalized/);
 await assert.rejects(prepareHostedGasClosureCommand({...innerRequest,first:request.first,second:request.second}),/eligible finalized/);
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

test('the company bundle preview rejects a block timestamp earlier than a fractional quote start',async()=>{
 const estimatedAt=new Date(time*1000+1).toISOString();
 const quote=quoteGas({...approval.quote,estimatedAt},estimatedAt);
 const input={...approval,quote};
 await assert.rejects(previewFinalizedCompanyBaseGas(reader('first',{}, {time}),reader('second',{}, {time}),input),
  /quote validity/);
 assert.equal((await previewFinalizedCompanyBaseGas(reader('first',{}, {time:time+1}),
  reader('second',{}, {time:time+1}),input)).projection.status,'PROJECTED');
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
 const calldata=packCompanyRevertBundle(approval),code='0x6000',quoteScope={...approval,bundleCalldataSha256:hashData(calldata),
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
    if(params[0]===approval.operation.entryPointAddress)return '0x6011';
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

 const key=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(key.publicKey.export({type:'spki',format:'pem'}));
 const runtimeManifest=Buffer.from(JSON.stringify({schemaVersion:1,chainId:'8453',contracts:[
  {role:'entry-point',address:approval.operation.entryPointAddress,runtimeSha256:hashData('0x6011')},
  {role:'paymaster',address:approval.operation.paymasterAddress,runtimeSha256:hashData(code)},
 ]}));
 const now=Number(expiry+20n)*1000;
 const target={releaseDigest:'1'.repeat(64),contractSetDigest:createHash('sha256').update(runtimeManifest).digest('hex'),
  databaseResourceId:'db-ABCD1234',databaseHost:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',
  functionVersionArn:'arn:aws:lambda:us-east-1:720232346199:function:orio-base-gas-close-prod:5',
  codeSha256:'2'.repeat(64),policyDigest:'3'.repeat(64),firstProvider:'one',secondProvider:'two',
  settlementKind:'COMPANY_PAID_OUTER_REVERT' as const};
 const body={...target,transactionId:approval.quote.transactionId,operationId:approval.operationId,
  transactionHash:observed.transactionHash,executionRef:'eip155:8453:userop:'+observed.operationHash.slice(2),
  quoteDigest:approval.quote.digest,evidenceDigest:observed.evidenceDigest,signedPayloadDigest:'4'.repeat(64),
  issuedAt:now,expiresAt:now+60_000};
 const request={first:reverted('one'),second:reverted('two'),receipt:quoteScope,target,publicKeyPem,runtimeManifest,
  expectedTrustSha256:createHash('sha256').update(publicKeyPem).digest('hex'),clock:()=>now,
  approval:{...body,signature:sign(null,hostedGasClosureApprovalBytes(body),key.privateKey).toString('base64')}};
 const companyPaid=await prepareHostedGasClosureCommand(request);
 assert.equal(companyPaid.cost.outcome,'REVERT');
 assert.equal(companyPaid.treasury.entryPointDecreaseWei,'0');
 assert.equal(companyPaid.treasury.relayerNetworkExpenseWei,'1120');
 await assert.rejects(prepareHostedGasClosureCommand({...request,first:reverted('one',{nonce:8n}),second:reverted('two',{nonce:8n})}),
  /unchanged nonce/);
 await assert.rejects(prepareHostedGasClosureCommand({...request,target:{...target,settlementKind:'SUCCESS'}}),/Untrusted or expired/);
 const early={spentAt:expiry-1n,finalizedTime:expiry};
 assert.equal((await observeFinalizedCompanyOuterRevert(reverted('one',early),reverted('two',early),quoteScope))
  .holdReleaseEvidence,'REVIEW_REQUIRED');
 const estimatedAt=new Date(time*1000+1).toISOString();
 const fractionalQuote=quoteGas({...approval.quote,estimatedAt},estimatedAt);
 const fractionalInput={...quoteScope,quote:fractionalQuote};
 const fractionalCalldata=packCompanyRevertBundle(fractionalInput);
 fractionalInput.bundleCalldataSha256=hashData(fractionalCalldata);
 const beforeStart={spentAt:BigInt(time)};
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',beforeStart,fractionalCalldata),
  reverted('two',beforeStart,fractionalCalldata),fractionalInput),/predates the quote/);
 const advanced={nonce:8n};
 assert.equal((await observeFinalizedCompanyOuterRevert(reverted('one',advanced),reverted('two',advanced),quoteScope))
  .holdReleaseEvidence,'REVIEW_REQUIRED');
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',advanced),reverted('two'),quoteScope),/disagree.*nonce/);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{outerStatus:'0x1'}),reverted('two'),quoteScope),/receipt mismatch/);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{paymasterCode:'0x6001'}),reverted('two'),quoteScope),
  /runtime differs/);
 const malformed=packCompanyRevertBundle(approval,expiry+60n);
 await assert.rejects(observeFinalizedCompanyOuterRevert(reverted('one',{},malformed),reverted('two',{},malformed),
  {...quoteScope,bundleCalldataSha256:hashData(malformed)}),/exact quoted paymaster permit/);
});
