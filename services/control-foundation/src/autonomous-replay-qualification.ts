import {chainObject} from './chain-evidence.ts';
import {qualificationFacts,qualificationSettlement} from './autonomous-replay-fixture.ts';

const deploymentBlock=BigInt(qualificationSettlement.deployment.deploymentBlock);
const expected=qualificationFacts.map(f=>({...f,block:BigInt(f.blockNumber)}));

export function readQualificationResume(value:unknown){
 const reply=chainObject(value),result=chainObject(reply.result);
 const count=result.completedFinancialFacts,steps=result.durableSteps;
 if(reply.ok!==true||result.state!=='DURABLE_REPLAY_PREFIX'||typeof count!=='number'||!Number.isInteger(count)||count<0||
  count>expected.length||typeof steps!=='number'||!Number.isInteger(steps)||steps<count||steps>2200||
  typeof result.throughBlock!=='string'||!/^[1-9][0-9]{0,9}(?![\s\S])/.test(result.throughBlock))
  throw Error('Invalid durable replay progress');
 const cursor=BigInt(result.throughBlock),last=expected[count-1],next=expected[count];
 if(cursor<deploymentBlock||last&&cursor<last.block||next&&cursor>=next.block||
  count===expected.length&&cursor!==last?.block||
  steps===0&&(result.blockHash!==null||result.logIndex!=='-1'||cursor!==deploymentBlock)||
  steps>0&&(typeof result.blockHash!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(result.blockHash)||
   result.logIndex!==(last&&last.block===cursor?last.logIndex:((1n<<256n)-1n).toString())))
  throw Error('Invalid durable replay checkpoint');
 return {cursor,position:count,durableSteps:steps};
}

/** Drives one private testnet importer. The database audit independently
 * matches transaction hashes, journals and balances after this observation. */
export async function observeQualificationReplay(dependencies:{
 invoke:()=>Promise<unknown>;
 wait:()=>Promise<void>;
 checkWindow:()=>void;
 onImported?:(event:{state:string;block:string})=>void;
 resume?:unknown;
}){
 const initial=dependencies.resume===undefined?{cursor:deploymentBlock-1n,position:0,durableSteps:0}:
  readQualificationResume(dependencies.resume);
 let {cursor,position}=initial,waiting=0;
 const report=(invocations:number)=>({status:'OBSERVED_EXPECTED_IMPORTS',invocations,resumedDurableSteps:initial.durableSteps,
  throughBlock:String(cursor),databaseAuditRequired:true});
 if(position===expected.length){dependencies.checkWindow();return report(0);}
 for(let calls=1;calls<=2200-initial.durableSteps;calls++){
  dependencies.checkWindow();
  const reply=chainObject(await dependencies.invoke());
  if(reply.ok===false){
   if(reply.error!=='AUTONOMOUS_IMPORT_REJECTED'||reply.retryable!==true)
    throw Error('Private importer rejected qualification replay');
  }else{
   if(reply.ok!==true)throw Error('Invalid importer response');
   const result=chainObject(reply.result);
   if(typeof result.throughBlock!=='string'||!/^[1-9][0-9]{0,9}$/.test(result.throughBlock))
    throw Error('Invalid importer height');
   const height=BigInt(result.throughBlock),next=expected[position]!;
   if(result.state!=='WAITING'){
    if(height<cursor||height>cursor+200n)throw Error('Out-of-order qualification progress');
    if(result.state==='EMPTY_ADVANCED'){
     if(height===cursor||height>=next.block)throw Error('Empty scan did not preserve expected settlement order');
    }else{
     if(result.state!==next.state||height!==next.block)throw Error('Unexpected qualification event');
     dependencies.onImported?.({state:next.state,block:String(height)});
     position++;
     if(position===expected.length){cursor=height;return report(calls);}
    }
    cursor=height;waiting=0;continue;
   }
  }
  if(++waiting>8)throw Error('Qualification replay stopped after repeated finality delays');
  await dependencies.wait();
 }
 throw Error('Qualification replay exceeded its invocation limit');
}
