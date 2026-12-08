import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AutonomousImportWorker} from '../src/autonomous-import-worker.ts';
import type {AutonomousImportTarget} from '../src/autonomous-import-worker.ts';
import {createAutonomousImportHandler,observeQualificationDependency} from '../src/autonomous-import-runtime.ts';
import {ChainFinalityPending} from '../src/chain-evidence.ts';
import {QualificationRpcUnavailable} from '../src/chain-rpc.ts';
import {autonomousTopics} from '../src/finalized-autonomous.ts';
import type {AutonomousDeployment,AutonomousReader} from '../src/finalized-autonomous.ts';
import {isQualificationSettlementDeployment,qualificationSettlement} from '../src/autonomous-replay-fixture.ts';

test('qualification dependency diagnostics redact all causes and preserve outcomes',async()=>{
 const lines:string[]=[];
 const emit=(line:string)=>{lines.push(line);};
 assert.equal(await observeQualificationDependency('db_cursor',async()=>42,emit),42);
 const failure=Error('secret endpoint, password and SQL');
 const fail=async()=>{throw failure;};
 const failedStages=['db_cursor','db_progress','rpc_first','rpc_second'] as const;
 for(const stage of failedStages){
  await assert.rejects(observeQualificationDependency(stage,fail,emit),error=>error===failure);
 }
 assert.deepEqual(lines.map(line=>JSON.parse(line)),failedStages
  .map(stage=>({event:'ORIO_QUALIFICATION_DEPENDENCY_FAILED',stage})));
 const pending=new ChainFinalityPending('not ready');
 await assert.rejects(observeQualificationDependency('rpc_first',async()=>{throw pending;},emit),error=>error===pending);
 assert.equal(lines.length,4);
 await assert.rejects(observeQualificationDependency('db_cursor',fail,()=>{throw Error('log failure');}),error=>error===failure);
 const token='sensitive token material';
 assert.equal(await observeQualificationDependency('db_iam_token',async()=>token,emit),token);
 await assert.rejects(observeQualificationDependency('db_iam_token',fail,emit),error=>error===failure);
 assert.deepEqual(lines.slice(4).map(line=>JSON.parse(line)),[
  'ORIO_QUALIFICATION_TOKEN_REQUESTED','ORIO_QUALIFICATION_TOKEN_READY',
  'ORIO_QUALIFICATION_TOKEN_REQUESTED','ORIO_QUALIFICATION_DEPENDENCY_FAILED',
 ].map(event=>({event,stage:'db_iam_token'})));
});
const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0'),hash=(n:number)=>'0x'+n.toString(16).padStart(64,'0');
const c:AutonomousDeployment={id:'worker',chainId:'84532',deploymentBlock:'1',controller:address(1),currency:address(2),vault:address(3),master:address(4),claims:address(5),companyRecipient:address(6),masterDecimals:6};
const topicAddress=(n:number)=>'0x'+'0'.repeat(24)+address(n).slice(2);
function transfer(index=0,from=7,to=8){return {blockNumber:'0x2',blockHash:hash(2),logIndex:'0x'+index.toString(16),transactionHash:hash(20),address:c.currency,
 topics:[autonomousTopics.transfer,topicAddress(from),topicAddress(to)],data:hash(100),removed:false};}
const checkpoint=(index=1)=>({...transfer(index),address:c.controller,topics:[autonomousTopics.checkpoint,hash(1),hash(0),hash(20)],data:'0x'});
test('private invocation identifies delayed finality without exposing provider or database errors',async()=>{
 const request={action:'step'};
 const signal={ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};
 const pending=createAutonomousImportHandler({step:async()=>{throw new ChainFinalityPending('Receipt is not finalized');}});
 assert.deepEqual(await pending(request),{...signal,retryable:true});
 assert.deepEqual(await pending({action:'step',throughBlock:'2'}),signal);
 const failure=createAutonomousImportHandler({step:async()=>{throw Error('private provider error');}});
 assert.deepEqual(await failure(request),signal);
});
test('qualification payout probe cannot accept caller-selected claims and is denied if not configured',async()=>{
 const command={action:'verify-committed-payout'};
 const rejected={ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};
 const worker={step:async()=>{throw Error('Probe must not run the importer step');}};
 assert.deepEqual(await createAutonomousImportHandler(worker)(command),rejected);
 let calls=0;
 const result={state:'COMMITTED_PAYOUT_REPLAYED',journalSequence:'3'};
 const probe=createAutonomousImportHandler(worker,async()=>{calls++;return result;});
 assert.deepEqual(await probe({...command,transactionHash:hash(1)}),rejected);
 assert.equal(calls,0);
 assert.deepEqual(await probe(command),{ok:true,result});
 assert.equal(calls,1);
 assert.equal(isQualificationSettlementDeployment(qualificationSettlement.deployment),true);
 assert.equal(isQualificationSettlementDeployment({...qualificationSettlement.deployment,controller:c.controller}),false);
});
test('durable replay probe rejects caller cursors and is unavailable without a fixed progress reader',async()=>{
 const command={action:'read-replay-progress'},denied={ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};
 const worker={step:async()=>assert.fail('Read-only probe must not run importer')};
 assert.deepEqual(await createAutonomousImportHandler(worker)(command),denied);
 const status={state:'DURABLE_REPLAY_PREFIX',completedFinancialFacts:0};
 const probe=createAutonomousImportHandler(worker,undefined,async()=>status);
 assert.deepEqual(await probe({...command,cursor:'63541125'}),denied);
 assert.deepEqual(await probe(command),{ok:true,result:status});
});
test('fixed qualification batch is bounded, checks remaining time and stops at the first financial event',async()=>{
 const action={action:'replay-batch'},ctx={getRemainingTimeInMillis:()=>90_000};
 const denied={ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};let calls=0;
 const worker={step:async()=>({state:'EMPTY_ADVANCED' as const,throughBlock:String(++calls)})};
 assert.deepEqual(await createAutonomousImportHandler(worker)(action,ctx),denied);
 const handler=createAutonomousImportHandler(worker,undefined,undefined,true);
 assert.deepEqual(await handler({...action,maxSteps:400},ctx),denied);
 assert.deepEqual(await handler(action,{getRemainingTimeInMillis:()=>64_999}),denied);
 assert.equal(calls,0);
 const full=await handler(action,ctx);
 assert.equal(calls,4);
 assert.deepEqual(full,{ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps:[1,2,3,4].map(n=>({state:'EMPTY_ADVANCED',throughBlock:String(n)}))}});
 const limited=await handler(action,{getRemainingTimeInMillis:()=>calls===4?90_000:64_999});
 assert.deepEqual(limited,{ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps:[{state:'EMPTY_ADVANCED',throughBlock:'5'}]}});
 let events=0;
 const financial=createAutonomousImportHandler({step:async()=>({state:'CLAIM_IMPORTED',throughBlock:String(++events)})},undefined,undefined,true);
 assert.deepEqual(await financial(action,ctx),{ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps:[{state:'CLAIM_IMPORTED',throughBlock:'1'}]}});
 assert.equal(events,1);
});
test('batch preserves committed quiet steps across recoverable reads and rejects unknown outcomes',async()=>{
 const action={action:'replay-batch'},ctx={getRemainingTimeInMillis:()=>90_000};
 for(const failure of [new ChainFinalityPending('pending'),new QualificationRpcUnavailable(),Error('unknown')]){
  let calls=0;
  const handler=createAutonomousImportHandler({step:async()=>{
   if(++calls===1)return {state:'EMPTY_ADVANCED',throughBlock:'2'};
   throw failure;
  }},undefined,undefined,true);
  assert.deepEqual(await handler(action,ctx),failure.message!=='unknown'?
   {ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps:[{state:'EMPTY_ADVANCED',throughBlock:'2'}]}}:
   {ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'});
  assert.equal(calls,2);
 }
});
function fixture(logs:unknown[]=[],mutate?:(source:string,method:string,params:unknown[],value:unknown)=>unknown){
 const calls:unknown[][]=[];
 const target:AutonomousImportTarget={cursor:async()=>({blockNumber:'1',logIndex:'-1'}),
  importExecution:async(...args)=>{calls.push(['execution',...args]);},importClaim:async(...args)=>{calls.push(['claim',...args]);},
  importTransfer:async input=>{calls.push(['transfer',input]);},advanceEmptyHistory:async height=>{calls.push(['empty',height]);}};
 const source=(sourceId:string):AutonomousReader=>({sourceId,request:async(method,params)=>{
  const value=method==='eth_chainId'?'0x14a34':method==='eth_getLogs'?structuredClone(logs):
   {number:params[0]==='finalized'?'0x2':params[0],hash:hash(Number(params[0]==='finalized'?2:BigInt(String(params[0]))))};
  return mutate?mutate(sourceId,method,params,value):value;
 }});
 return {calls,target,source,worker:()=>new AutonomousImportWorker(source('first'),source('second'),c,target)};
}
test('discovers the earliest ordinary transfer before a later checkpoint',async()=>{
 const f=fixture([checkpoint(),transfer()]);
 assert.equal((await f.worker().step()).state,'TRANSFER_IMPORTED');
 assert.deepEqual(f.calls,[['transfer',{transactionHash:hash(20),logIndex:'0',senderAddress:address(7),recipientAddress:address(8),units:'100'}]]);
});
test('keeps agreed zero wallet transfers out of monetary discovery',async()=>{
 const noop={...transfer(),data:hash(0)};
 const after=fixture([noop,checkpoint()]);
 assert.equal((await after.worker().step()).state,'EXECUTION_IMPORTED');
 assert.deepEqual(after.calls,[['execution',hash(20),'1']]);
 const quiet=fixture([noop]);
 assert.deepEqual(await quiet.worker().step(),{state:'EMPTY_ADVANCED',throughBlock:'2'});
 const disputed=fixture([noop],(s,m,_p,v)=>s==='second'&&m==='eth_getLogs'?[]:v);
 await assert.rejects(disputed.worker().step(),/sources disagree/);
 assert.equal(disputed.calls.length,0);
});
test('mint and burn discovery selects their next checkpoint, while orphan burns stop',async()=>{
 for(const [from,to] of [[0,7],[7,0]]){
  const f=fixture([transfer(0,from,to),checkpoint()]);
  assert.equal((await f.worker().step()).state,'EXECUTION_IMPORTED');assert.deepEqual(f.calls,[['execution',hash(20),'1']]);
 }
 const orphan=fixture([transfer(0,7,0)]);await assert.rejects(orphan.worker().step(),/lacks checkpoint/);assert.equal(orphan.calls.length,0);
});
test('discovers claims and checkpoints without interpreting them as token transfers',async()=>{
 for(const [log,kind] of [[checkpoint(),'execution'],[{...transfer(),address:c.claims,topics:[autonomousTopics.claim,topicAddress(8)]},'claim']] as const){
  const f=fixture([log]);await f.worker().step();assert.equal(f.calls[0]![0],kind);
 }
});
test('two-source disagreement, duplicates, removed logs and wrong-chain reads cannot reach accounting',async()=>{
 const cases=[
  fixture([transfer()],(s,m,_p,v)=>s==='second'&&m==='eth_getLogs'?[]:v),
  fixture([transfer(),transfer()]),fixture([{...transfer(),removed:true}]),fixture([{...transfer(),address:c.master}]),
  fixture([transfer()],(_s,m,_p,v)=>m==='eth_chainId'?'0x2105':v),
  fixture([transfer()],(_s,m,_p,v)=>m==='eth_getLogs'?Array(10001).fill(transfer()):v),
 ];
 for(const f of cases){await assert.rejects(f.worker().step());assert.equal(f.calls.length,0);}
 const f=fixture();assert.throws(()=>new AutonomousImportWorker(f.source('same'),f.source('same'),c,f.target));
});
test('uses the lower finalized head, bounds catch-up and waits after the completed finalized block',async()=>{
 const ranges:unknown[]=[];
 const f=fixture([],(_s,m,p,v)=>{
  if(m==='eth_getBlockByNumber'&&p[0]==='finalized')return {number:'0x1388',hash:hash(5000)};
  if(m==='eth_getLogs')ranges.push(p[0]);return v;
 });
 assert.deepEqual(await f.worker().step(),{state:'EMPTY_ADVANCED',throughBlock:'2000'});
 assert.equal((ranges[0] as {toBlock:string}).toBlock,'0x7d0');
 const lag=fixture([], (s,m,p,v)=>m==='eth_getBlockByNumber'&&p[0]==='finalized'&&s==='second'?{number:'0x1',hash:hash(1)}:v);
 assert.equal((await lag.worker().step()).throughBlock,'1');
 lag.target.cursor=async()=>({blockNumber:'1',logIndex:((1n<<256n)-1n).toString()});
 assert.equal((await lag.worker().step()).state,'WAITING');assert.equal(lag.calls.length,1);
});
test('a fully processed cursor must not hide a finalized block disagreement',async()=>{
 const complete=((1n<<256n)-1n).toString();
 const sameHeight=fixture([], (s,m,p,v)=>s==='second'&&m==='eth_getBlockByNumber'&&p[0]==='finalized'
  ?{number:'0x2',hash:hash(99)}:v);
 sameHeight.target.cursor=async()=>({blockNumber:'2',logIndex:complete});
 await assert.rejects(sameHeight.worker().step(),/sources disagree on the completed finalized block/);
 assert.deepEqual(sameHeight.calls,[]);

 const differentHeights=fixture([], (s,m,p,v)=>{
  if(m==='eth_getLogs')assert.fail('A completed block needs only a canonical anchor check');
  if(m==='eth_getBlockByNumber'&&s==='first'&&p[0]==='0x1')return {number:'0x1',hash:hash(99)};
  return m==='eth_getBlockByNumber'&&s==='second'&&p[0]==='finalized'?{number:'0x1',hash:hash(1)}:v;
 });
 differentHeights.target.cursor=async()=>({blockNumber:'1',logIndex:complete});
 await assert.rejects(differentHeights.worker().step(),/sources disagree on the completed finalized block/);
 assert.deepEqual(differentHeights.calls,[]);
});
test('respects the hosted provider log range on both sources',async()=>{
 const ranges:{fromBlock:string;toBlock:string}[]=[];
 const f=fixture([],(_source,method,params,value)=>{
  if(method==='eth_getBlockByNumber'&&params[0]==='finalized')return {number:'0x1388',hash:hash(5000)};
  if(method==='eth_getLogs')ranges.push(params[0] as typeof ranges[number]);
  return value;
 });
 const worker=new AutonomousImportWorker(f.source('first'),f.source('second'),c,f.target,200n);
 assert.deepEqual(await worker.step(),{state:'EMPTY_ADVANCED',throughBlock:'200'});
 assert.deepEqual(ranges.map(({fromBlock,toBlock})=>[fromBlock,toBlock]),[['0x1','0xc8'],['0x1','0xc8']]);
 assert.throws(()=>new AutonomousImportWorker(f.source('first'),f.source('second'),c,f.target,0n),/Invalid autonomous scan window/);
});
test('rechecks canonical anchor after event reads and refuses a changed finalized identity',async()=>{
 let reads=0;
 const changing=fixture([], (s,m,p,v)=>s==='first'&&m==='eth_getBlockByNumber'&&p[0]!=='finalized'&&++reads===2?{number:'0x2',hash:hash(99)}:v);
 await assert.rejects(changing.worker().step());assert.equal(changing.calls.length,0);
 const wrong=fixture([],(_s,m,p,v)=>m==='eth_getBlockByNumber'&&p[0]==='finalized'?{number:'0x2',hash:hash(99)}:v);
 await assert.rejects(wrong.worker().step(),/finalized mismatch/);assert.equal(wrong.calls.length,0);
});
test('does not swallow target failures or advance a cursor on their behalf',async()=>{
 const f=fixture([transfer()]);f.target.importTransfer=async()=>{throw Error('atomic target failed');};
 await assert.rejects(f.worker().step(),/atomic target failed/);assert.equal(f.calls.length,0);
 f.target.cursor=async()=>({blockNumber:'0',logIndex:'-1'});await assert.rejects(f.worker().step(),/Invalid autonomous cursor/);
});
