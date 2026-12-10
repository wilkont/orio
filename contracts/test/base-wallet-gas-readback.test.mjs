import assert from 'node:assert/strict';
import test from 'node:test';
import { createWalletGasReadbackHandler,walletGasArchiveReadbackCanary } from '../sdk/base-wallet-gas-readback.mjs';
import { baseWalletEntryPoint } from '../../services/control-foundation/src/chain-rpc.ts';
import { userOperationEventTopic } from '../../services/control-foundation/src/base-entry-point-event.ts';

const canary=walletGasArchiveReadbackCanary();
const versionArn='arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-approval-prod:5';
const context={invokedFunctionArn:versionArn};
const event={action:'check-wallet-gas-readback'};
const hash=n=>'0x'+n.toString(16).padStart(64,'0');
const scope={bucket:'orio-base-wallet-admission-720232346199-useast1',
 encryptionKeyArn:'arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111',
 firstProvider:'first',secondProvider:'second'};
const configuration={versionArn,archiveScope:scope,canary:{...canary.reference,versionId:'readback-version'},
 first:{sourceId:'first',endpoint:'https://first.example/'},second:{sourceId:'second',endpoint:'https://second.example/'}};

function fixture({overgrant=false,disagree=false,wrongVersion=false,stale=false,unexpectedHistory=false}={}){
 const calls={sql:[],rpc:[],s3:[]};
 const connectRead=async()=>({async query(sql){
  calls.sql.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{db:'orio_base_ledger',login:'orio_base_wallet_dispatch_reader',
   effective:'orio_base_wallet_dispatch_reader',tls:true,primary:true}]};
  if(sql.includes(' AS read_attempt'))return {rows:[{read_attempt:true,claim:overgrant,bind:false,create_schema_objects:false,
   elevated:false,direct_table_access:false}]};
  if(sql.includes(' AS direct_post'))return {rows:[{quote:true,stage:false,post:false,direct_post:false,
   direct_close_access:false,read_only:true}]};
  return {rows:[]};
 },release(){calls.sql.push('release');}});

 const fetchImplementation=async(url,init)=>{
  const {id,method,params}=JSON.parse(init.body),isFirst=String(url).includes('first');
  calls.rpc.push(method);
  let result;
  if(method==='eth_chainId')result='0x2105';
  else if(method==='eth_getBlockByNumber'){
   const height=params[0]==='finalized'?(isFirst?10:11):Number(BigInt(params[0]));
   const blockHash=disagree&&!isFirst?hash(99):hash(height);
   result={number:'0x'+height.toString(16),hash:blockHash,timestamp:stale?'0x1':'0x1000'};
  }else{
   assert.equal(method,'eth_getLogs');
   const [filter]=params;
   assert.equal(filter.address,baseWalletEntryPoint);
   assert.deepEqual([filter.fromBlock,filter.toBlock],['0xa','0xa']);
   assert.equal(filter.topics[0],userOperationEventTopic);
   assert.match(filter.topics[1],/^0x[a-f0-9]{64}$/);
   result=unexpectedHistory?[{}]:[];
  }
  return Response.json({jsonrpc:'2.0',id,result});
 };
 const archiveClient={async send(command){
  calls.s3.push(command.input);
  const reference=configuration.canary;
  return {$metadata:{httpStatusCode:200},VersionId:wrongVersion?'substitute':reference.versionId,ContentLength:reference.bytes,
   ContentType:'application/json',ServerSideEncryption:'aws:kms',SSEKMSKeyId:scope.encryptionKeyArn,
   ChecksumType:'FULL_OBJECT',ChecksumSHA256:Buffer.from(reference.sha256,'hex').toString('base64'),
   Body:{async *[Symbol.asyncIterator](){yield canary.bytes;}}};
 }};
 return {calls,handler:createWalletGasReadbackHandler(configuration,
  {connectRead,archiveClient,fetchImplementation,clock:()=>4_100_000})};
}

test('readback verifies the exact deployed login, synthetic archive and two finalized gateway paths',async()=>{
 const {handler,calls}=fixture();
 for(const input of [{action:'issue-wallet-gas-approval'},{...event,archiveVersion:'other'},null])
  assert.deepEqual(await handler(input,context),{ok:false,error:'WALLET_GAS_READBACK_REJECTED'});
 assert.equal((await handler(event,{invokedFunctionArn:versionArn.replace(':5',':$LATEST')})).ok,false);
 assert.deepEqual(calls,{sql:[],rpc:[],s3:[]});
 assert.deepEqual(await handler(event,context),{ok:true,status:'PRIVATE_WALLET_GAS_READBACK_VERIFIED',
  checks:{ledger:true,rpc:true,archive:true},checkpoint:{blockNumber:'10',blockHash:hash(10)},financialExecutionEnabled:false});
 assert.deepEqual(calls.sql.slice(-2),['ROLLBACK','release']);
 assert.equal(calls.sql[0],'BEGIN READ ONLY');
 assert.equal(calls.rpc.filter(method=>method==='eth_getLogs').length,2);
 assert.deepEqual(calls.s3,[{Bucket:scope.bucket,ExpectedBucketOwner:'720232346199',Key:'proof/'+canary.reference.sha256+'.json',
  VersionId:configuration.canary.versionId,ChecksumMode:'ENABLED'}]);
});

test('readback reports the failing connection without accepting a wrong scope or evidence',async()=>{
 for(const [options,failed] of [[{overgrant:true},'ledger'],[{disagree:true},'rpc'],[{wrongVersion:true},'archive'],
  [{stale:true},'rpc'],[{unexpectedHistory:true},'rpc']]){
  const {handler}=fixture(options);
  const result=await handler(event,context);
  assert.equal(result.ok,false);
  assert.equal(result.error,'WALLET_GAS_READBACK_FAILED');
  assert.deepEqual(Object.entries(result.checks).filter(([,ok])=>!ok),[[failed,false]]);
 }
 assert.throws(()=>createWalletGasReadbackHandler({...configuration,canary:{...configuration.canary,sha256:'f'.repeat(64)}},{}),/readback scope/);
});
