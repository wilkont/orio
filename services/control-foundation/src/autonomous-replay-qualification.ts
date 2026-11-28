import {chainObject} from './chain-evidence.ts';

const deploymentBlock=63172720n;
const expected=[
 {state:'EXECUTION_IMPORTED',block:63540790n},
 {state:'EXECUTION_IMPORTED',block:63541125n},
 {state:'CLAIM_IMPORTED',block:63541137n},
] as const;

/** Drives one private testnet importer. The database audit independently
 * matches transaction hashes, journals and balances after this observation. */
export async function observeQualificationReplay(dependencies:{
 invoke:()=>Promise<unknown>;
 wait:()=>Promise<void>;
 checkWindow:()=>void;
 onImported?:(event:{state:string;block:string})=>void;
}){
 let cursor=deploymentBlock-1n,position=0,waiting=0;
 for(let calls=1;calls<=2200;calls++){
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
     if(position===expected.length)return {status:'OBSERVED_EXPECTED_IMPORTS',invocations:calls,throughBlock:String(height),databaseAuditRequired:true};
    }
    cursor=height;waiting=0;continue;
   }
  }
  if(++waiting>8)throw Error('Qualification replay stopped after repeated finality delays');
  await dependencies.wait();
 }
 throw Error('Qualification replay exceeded its invocation limit');
}
