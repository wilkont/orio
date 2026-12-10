import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { userOperationEventTopic,verifyFinalizedUserOperation } from '../../services/control-foundation/src/finalized-user-operation.ts';
import { HttpsBaseWalletOperationHistoryReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { observeHostedBaseWalletDispatch,readHostedBaseWalletDispatchAttempt } from '../sdk/base-wallet-dispatch-recovery.mjs';
import { projectRecoveredWalletGas,previewRecoveredHostedWalletGas } from '../sdk/base-wallet-dispatch-gas.mjs';
import { fixture as feeFixture,source as feeSource,time as feeTime } from '../../services/control-foundation/test/fixtures/base-final-fee.ts';

const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const word=value=>BigInt(value).toString(16).padStart(64,'0');
const hash=value=>'0x'+word(value);
const address=value=>'0x'+word(value).slice(-40);
const hashSha=value=>createHash('sha256').update(value).digest('hex');
const contractSetDigest='a'.repeat(64);
const facts={chainId:'8453',userOperationHash:hash(31),sender:address(7),blockNumber:'10',
 transactionId:'fixture-transaction',operationId:'fixture-operation',signedEnvelopeDigest:'b'.repeat(64)};
const admitted={...facts,digest:gasDigest(facts),status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',
 entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false};
const proofBytes=Buffer.from(JSON.stringify({schemaVersion:1,contractSetDigest,firstProvider:'one',secondProvider:'two',
 operation:{nonce:'7',paymaster:address(8)},report:admitted}));
const expectedProofSha256=hashSha(proofBytes),executionRef='eip155:8453:userop:'+facts.userOperationHash.slice(2);
const input={proofBytes,expectedProofSha256,expectedContractSetDigest:contractSetDigest,fromBlock:'10',throughBlock:'12',
 first:{sourceId:'one',endpoint:'https://one.example'},second:{sourceId:'two',endpoint:'https://two.example'},
 binding:{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',reportSha256:expectedProofSha256,admissionDigest:admitted.digest,
  executionRef,archiveVersion:'fixture-readback-version',broadcastAuthorized:false,financialExecutionEnabled:false}};
const tx=hash(41),includedAt='0xb';
const log={address:entryPoint,transactionHash:tx,blockHash:hash(11),blockNumber:includedAt,logIndex:'0x2',removed:false,
 topics:[userOperationEventTopic,facts.userOperationHash,hash(7),hash(8)],data:'0x'+[7,1,200,30].map(word).join('')};
const before={...log,logIndex:'0x1',topics:['0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972'],data:'0x'};
const transport=(options={})=>async(url,init)=>{
 const {method,params,id}=JSON.parse(init.body);
 let result;
 if(method==='eth_chainId')result='0x2105';
 else if(method==='eth_getBlockByNumber'){
  const number=params[0]==='finalized'?options.finalized??'0xc':params[0];
  result={number,hash:hash(BigInt(number))};
 }else if(method==='eth_getLogs'){
  assert.deepEqual(params,[{fromBlock:'0xa',toBlock:'0xc',address:entryPoint,topics:[userOperationEventTopic,facts.userOperationHash]}]);
  result=options.logs?.(url)??[log];
 }else{
  assert.equal(method,'eth_getTransactionReceipt');
  assert.deepEqual(params,[tx]);
  result={transactionHash:tx,blockHash:log.blockHash,blockNumber:includedAt,status:'0x1',logs:[before,{...log,...options.receiptEvent}]};
 }
 return Response.json({jsonrpc:'2.0',id,result});
};

test('recovers the exact finalized event and preserves the fee and broadcast boundaries',async()=>{
 const result=await observeHostedBaseWalletDispatch(input,{fetch:transport()});
 assert.equal(result.status,'FINALIZED_WALLET_DISPATCH_OBSERVED');
 assert.equal(result.executionRef,executionRef);
 assert.equal(result.receipt.entryPointDebitWei,'200');
 assert.equal(result.receipt.success,true);
 assert.equal(result.retryAuthorized,false);
 assert.equal(result.ledgerPosted,false);
 await assert.rejects(observeHostedBaseWalletDispatch(input,{fetch:transport({receiptEvent:{data:'0x'+[9,1,200,30].map(word).join('')}})}),/event values/);
});

test('distinguishes an empty finalized window from disagreement, duplicates and unfinalized ranges',async()=>{
 const unresolved=await observeHostedBaseWalletDispatch(input,{fetch:transport({logs:()=>[]})});
 assert.equal(unresolved.status,'WALLET_DISPATCH_UNRESOLVED');
 assert.equal(unresolved.retryAuthorized,false);
 await assert.rejects(observeHostedBaseWalletDispatch(input,{fetch:transport({logs:url=>url.includes('one.example')?[log]:[]})}),/providers disagree/);
 await assert.rejects(observeHostedBaseWalletDispatch(input,{fetch:transport({logs:()=>[log,log]})}),/Duplicate/);
 await assert.rejects(observeHostedBaseWalletDispatch(input,{fetch:transport({finalized:'0xb'})}),/has not finalized/);
 const noRpc=async()=>assert.fail('Unbound input reached RPC');
 await assert.rejects(observeHostedBaseWalletDispatch({...input,throughBlock:'210'},{fetch:noRpc}),/outside the bound/);
 await assert.rejects(observeHostedBaseWalletDispatch({...input,binding:{...input.binding,reportSha256:'a'.repeat(64)}},{fetch:noRpc}),/Untrusted/);
 const reader=new HttpsBaseWalletOperationHistoryReader(input.first,facts.userOperationHash,noRpc);
 await assert.rejects(async()=>reader.request('eth_sendUserOperation',[]),/Unsupported/);
});


test('reads only the archive-bound attempt without treating a database row as chain evidence',async()=>{
 const role='orio_base_wallet_dispatch_worker',calls=[];
 const row={status:'WALLET_DISPATCH_ATTEMPT_RECORDED',executionRef,admissionDigest:admitted.digest,
  signedRequestDigest:'c'.repeat(64),bundlerScopeDigest:'d'.repeat(64),claimedAtMs:'1000',expiresAtMs:'1001',
  submissionObserved:false,retryAuthorized:false};
 const connect=receipt=>async()=>({async query(sql,parameters){
  calls.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{db:'orio_base_ledger',login:role,effective:role,tls:true,primary:true}]};
  if(sql.includes('read_hosted_base_wallet_dispatch')){
   assert.deepEqual(JSON.parse(parameters[0]),{executionRef,contractSetDigest,admissionDigest:admitted.digest,
    archiveVersion:input.binding.archiveVersion,reportSha256:expectedProofSha256,transactionId:facts.transactionId,
    operationId:facts.operationId,signedEnvelopeDigest:facts.signedEnvelopeDigest});
   return {rows:[{receipt}]};
  }
  return {command:sql};
 },release(){calls.push('release');}});
 assert.deepEqual(await readHostedBaseWalletDispatchAttempt(input,connect(row)),row);
 assert.equal(calls[0],'BEGIN READ ONLY');
 assert.deepEqual(calls.slice(-2),['ROLLBACK','release']);
 const missing={...row,status:'WALLET_DISPATCH_ATTEMPT_NOT_RECORDED',signedRequestDigest:null,bundlerScopeDigest:null,
  claimedAtMs:null,expiresAtMs:null};
 assert.deepEqual(await readHostedBaseWalletDispatchAttempt(input,connect(missing)),missing);
 await assert.rejects(readHostedBaseWalletDispatchAttempt(input,connect({...row,retryAuthorized:true})),/unexpected wallet dispatch/);
 await assert.rejects(readHostedBaseWalletDispatchAttempt({...input,binding:{...input.binding,archiveVersion:'null'}},
  async()=>assert.fail('A missing archive version reached the database')),/exact retained proof version/);
});


test('projects gas only for the exact recorded attempt and dedicated finalized bundle',async()=>{
 const fee=feeFixture(),first=feeSource('one'),second=feeSource('two');
 const receipt=await verifyFinalizedUserOperation(first,second,fee.operation);
 const attempt={status:'WALLET_DISPATCH_ATTEMPT_RECORDED',executionRef:receipt.executionRef,
  claimedAtMs:String((feeTime+20)*1000+1),expiresAtMs:String(Date.parse(fee.quote.expiresAt)),retryAuthorized:false};
 const observation={status:'FINALIZED_WALLET_DISPATCH_OBSERVED',executionRef:receipt.executionRef,receipt,retryAuthorized:false};
 const feeRoute={bundleOperationCount:1,relayer:fee.relayerAddress,attribution:fee.attribution};
 const request={...fee,attempt,observation,feeRoute};
 const projection=await projectRecoveredWalletGas(first,second,request);
 assert.equal(projection.projection.chargeUnits,'820');
 assert.equal(projection.projection.refundUnits,'1520');
 assert.equal(projection.chargeAuthorized,false);
 assert.equal(projection.ledgerPosted,false);
 assert.equal(projection.retryAuthorized,false);

 await assert.rejects(projectRecoveredWalletGas(first,second,{...request,
  attempt:{...attempt,status:'WALLET_DISPATCH_ATTEMPT_NOT_RECORDED'}}),/recorded dispatch/);
 await assert.rejects(projectRecoveredWalletGas(first,second,{...request,
  attempt:{...attempt,claimedAtMs:String((feeTime+21)*1000)}}),/recorded dispatch deadline/);
 await assert.rejects(projectRecoveredWalletGas(first,second,{...request,
  attempt:{...attempt,claimedAtMs:String((feeTime+19)*1000),expiresAtMs:String((feeTime+20)*1000)}}),/recorded dispatch deadline/);
 await assert.rejects(projectRecoveredWalletGas(first,second,{...request,
  observation:{...observation,receipt:{...receipt,entryPointDebitWei:'701'}}}),/Final gas evidence changed/);
 await assert.rejects(projectRecoveredWalletGas(feeSource('one',{shared:true}),feeSource('two',{shared:true}),request),/Shared bundle/);
});

test('hosted projection rejects a substituted reservation before reading the chain or database',async()=>{
 const {quote,feeBasisDigest,walletActionDigest}=feeFixture();
 await assert.rejects(previewRecoveredHostedWalletGas({recovery:input,bundler:{sourceId:'test',endpoint:'https://test.example/'},
  reservation:{quote,feeBasisDigest,walletActionDigest,authorizationDigest:'f'.repeat(64)}},{
  connect:async()=>assert.fail('An unrelated reservation reached the database'),
  fetchImplementation:async()=>assert.fail('An unrelated reservation reached RPC'),
 }),/original committed reservation/);
});
