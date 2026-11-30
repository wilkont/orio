import test from 'node:test';
import assert from 'node:assert/strict';
import {observeQualificationReplay,verifyQualificationReplayOpening} from '../src/autonomous-replay-qualification.ts';

const ok=(state:string,height:number)=>({ok:true,result:{state,throughBlock:String(height)}});
const checks={checkWindow:()=>{},wait:async()=>{}};

test('bounds and observes the full historical replay, then requires a database audit',async()=>{
 let cursor=63172719,calls=0;
 const expected=[[63540790,'EXECUTION_IMPORTED'],[63541125,'EXECUTION_IMPORTED'],[63541137,'CLAIM_IMPORTED']] as const;
 const observed:string[]=[];
 const report=await observeQualificationReplay({...checks,
  invoke:async()=>{
   calls++;
   if(calls===1)return {ok:false,error:'AUTONOMOUS_IMPORT_REJECTED',retryable:true};
   const [target,state]=expected[observed.length]!;
   if(cursor+199>=target){cursor=target;return ok(state,cursor);}
   cursor+=199;return ok('EMPTY_ADVANCED',cursor);
  },
  onImported:event=>observed.push(event.block),
 });
 assert.deepEqual(observed,['63540790','63541125','63541137']);
 assert.equal(report.databaseAuditRequired,true);
 assert.equal(report.invocations,calls);
 assert.ok(calls>1850&&calls<2200);
});

test('halts on unexpected or oversized progress and does not retry generic failures',async()=>{
 for(const reply of [ok('EMPTY_ADVANCED',63172920),ok('TRANSFER_IMPORTED',63172720),
  {ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'}]){
  let calls=0;
  await assert.rejects(observeQualificationReplay({...checks,invoke:async()=>{calls++;return reply;}}));
  assert.equal(calls,1);
 }
});

test('limits finality delays and checks the deadline before each invoke',async()=>{
 let calls=0;
 await assert.rejects(observeQualificationReplay({...checks,invoke:async()=>{calls++;return ok('WAITING',63172720);}}),/repeated finality delays/);
 assert.equal(calls,9);
 await assert.rejects(observeQualificationReplay({...checks,checkWindow:()=>{throw Error('expired');},invoke:async()=>{calls++;}}),/expired/);
 assert.equal(calls,9);
});

const resume=(block:string,log:string,count:number,steps:number)=>({ok:true,result:{
 state:'DURABLE_REPLAY_PREFIX',throughBlock:block,logIndex:log,completedFinancialFacts:count,durableSteps:steps,
 blockHash:'0x'+'1'.repeat(64),
}});
test('fresh mode requires an empty read-only opening; only resume accepts committed steps',async()=>{
 const fresh=resume('63172720','-1',0,0);
 const opening={...fresh,result:{...fresh.result,blockHash:null}};
 const progressed=resume('63541125','12',2,1852);
 const rejected={ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};
 assert.equal(await verifyQualificationReplayOpening(checks.checkWindow,async()=>opening,false),opening);
 assert.equal(await verifyQualificationReplayOpening(checks.checkWindow,async()=>progressed,true),progressed);
 await assert.rejects(verifyQualificationReplayOpening(checks.checkWindow,async()=>progressed,false),/untouched replay database/);
 for(const value of [fresh,rejected,{...opening,result:{...opening.result,throughBlock:'63172721'}}])
  await assert.rejects(verifyQualificationReplayOpening(checks.checkWindow,async()=>value,false),/Invalid durable replay/);
 await assert.rejects(verifyQualificationReplayOpening(checks.checkWindow,async()=>{throw Error('unknown transport outcome');},false),
  /unknown transport outcome/);
 let checksRun=0;
 await assert.rejects(verifyQualificationReplayOpening(()=>{if(++checksRun===2)throw Error('expired after probe');},async()=>opening,false),
  /expired after probe/);
 await assert.rejects(verifyQualificationReplayOpening(()=>{throw Error('expired before probe');},async()=>assert.fail('should not invoke'),false),
  /expired before probe/);
});
test('explicit durable resume does not repeat committed financial facts or treat transport failure as a retry',async()=>{
 const start=resume('63541125','12',2,1852);
 let calls=0;
 await assert.rejects(observeQualificationReplay({...checks,resume:start,invoke:async()=>{calls++;throw Error('unknown invoke outcome');}}),
  /unknown invoke outcome/);
 assert.equal(calls,1);
 const result=await observeQualificationReplay({...checks,resume:start,invoke:async()=>ok('CLAIM_IMPORTED',63541137)});
 assert.equal(result.invocations,1);
 assert.equal(result.resumedDurableSteps,1852);
 const terminal=await observeQualificationReplay({...checks,resume:resume('63541137','6',3,1853),
  invoke:async()=>assert.fail('already committed terminal payout')});
 assert.equal(terminal.invocations,0);
 assert.equal(terminal.databaseAuditRequired,true);
 for(const bad of [resume('63541125','13',2,1852),resume('63541125','12',1,1852),resume('63541137','6',3,2)])
  await assert.rejects(observeQualificationReplay({...checks,resume:bad,invoke:async()=>assert.fail('bad resume')}),
   /Invalid durable replay/);
});
test('batches group quiet writes without relaxing per-step progress and boundary checks',async()=>{
 const batch=(...steps:ReturnType<typeof ok>[])=>({ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps:steps.map(x=>x.result)}});
 const start=resume('63541125','12',2,1852);
 const report=await observeQualificationReplay({...checks,resume:start,
  invoke:async()=>batch(ok('EMPTY_ADVANCED',63541130),ok('CLAIM_IMPORTED',63541137))});
 assert.equal(report.invocations,1);
 assert.equal(report.observedSteps,2);
 for(const reply of [batch(ok('CLAIM_IMPORTED',63541137),ok('EMPTY_ADVANCED',63541138)),
  batch(ok('EMPTY_ADVANCED',63541137)),batch(),batch(...Array.from({length:5},()=>ok('WAITING',63541125)))])
  await assert.rejects(observeQualificationReplay({...checks,resume:start,invoke:async()=>reply}));
});

test('a healthy full replay batches historical quiet scans without changing their count',async()=>{
 let cursor=63172720,position=0;
 const activities=[[63540790,'EXECUTION_IMPORTED'],[63541125,'EXECUTION_IMPORTED'],[63541137,'CLAIM_IMPORTED']] as const;
 const report=await observeQualificationReplay({...checks,invoke:async()=>{
  const steps=[];
  while(steps.length<4){
   const [height,state]=activities[position]!;
   if(cursor+199>=height){cursor=height;position++;steps.push(ok(state,height).result);break;}
   cursor+=199;
   steps.push(ok('EMPTY_ADVANCED',cursor).result);
  }
  return {ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps}};
 }});
 assert.ok(report.observedSteps>=1850&&report.observedSteps<2200);
 assert.ok(report.invocations>=460&&report.invocations<500);
 assert.equal(report.throughBlock,'63541137');
});
