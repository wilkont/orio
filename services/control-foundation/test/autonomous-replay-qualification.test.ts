import test from 'node:test';
import assert from 'node:assert/strict';
import {observeQualificationReplay} from '../src/autonomous-replay-qualification.ts';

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
