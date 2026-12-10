import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { userOperationEventTopic } from '../../services/control-foundation/src/finalized-user-operation.ts';
import { HttpsBaseWalletOperationHistoryReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { observeHostedBaseWalletDispatch } from '../sdk/base-wallet-dispatch-recovery.mjs';

const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const word=value=>BigInt(value).toString(16).padStart(64,'0');
const hash=value=>'0x'+word(value);
const address=value=>'0x'+word(value).slice(-40);
const hashSha=value=>createHash('sha256').update(value).digest('hex');
const facts={chainId:'8453',userOperationHash:hash(31),sender:address(7),blockNumber:'10'};
const admitted={...facts,digest:gasDigest(facts),status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',
 entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false};
const proofBytes=Buffer.from(JSON.stringify({schemaVersion:1,firstProvider:'one',secondProvider:'two',
 operation:{nonce:'7',paymaster:address(8)},report:admitted}));
const expectedProofSha256=hashSha(proofBytes),executionRef='eip155:8453:userop:'+facts.userOperationHash.slice(2);
const input={proofBytes,expectedProofSha256,fromBlock:'10',throughBlock:'12',
 first:{sourceId:'one',endpoint:'https://one.example'},second:{sourceId:'two',endpoint:'https://two.example'},
 binding:{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',reportSha256:expectedProofSha256,admissionDigest:admitted.digest,
  executionRef,broadcastAuthorized:false,financialExecutionEnabled:false}};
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
