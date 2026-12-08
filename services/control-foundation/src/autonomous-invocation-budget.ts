import {lstat,mkdir,open,readFile,readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';

export const qualificationInvocationLimit=500;
const header='window.json';
type Action='replay-batch'|'verify-committed-payout'|'read-replay-progress';
type Scope={functionArn:string;codeSha256:string;deadline:number};
async function syncDirectory(path:string){
 if(process.platform==='win32')return;
 const handle=await open(path,'r');
 try{await handle.sync();}finally{await handle.close();}
}

/** Local accounting, not an AWS quota. Reserve durably before attempting any invoke.
 * Unknown outcomes consume a ticket; resume uses the same private directory. */
export async function openQualificationInvocationBudget(
 directory:string,scope:Scope,resume:boolean, now=Date.now,
){
 const expected=JSON.stringify(scope)+'\n';
 if(!resume){
  await mkdir(directory,{mode:0o700});
  const file=await open(join(directory,header),'wx',0o600);
  try{await file.writeFile(expected);await file.sync();}finally{await file.close();}
  await syncDirectory(directory);
  await syncDirectory(dirname(directory));
 }
 const folder=await lstat(directory), metadata=await lstat(join(directory,header));
 if(!folder.isDirectory()||folder.isSymbolicLink()||!metadata.isFile()||metadata.isSymbolicLink()||
  (process.platform!=='win32'&&(folder.mode&0o077||metadata.mode&0o077))||
  await readFile(join(directory,header),'utf8')!==expected)
  throw Error('Qualification invocation ledger differs from the approved scope');
 const prefix='attempt-';
 const name=(i:number)=>prefix+String(i).padStart(3,'0');
 const current=await readdir(directory,{withFileTypes:true});
 const attempts=current.filter(item=>item.name!==header);
 if(attempts.length>qualificationInvocationLimit)throw Error('Invalid qualification invocation ledger');
 const ordered=attempts.sort((a,b)=>a.name.localeCompare(b.name));
 if(ordered.some((item,i)=>!item.isFile()||item.name!==name(i+1)))
  throw Error('Invalid qualification invocation ledger');

 let next=ordered.length+1;
 return {
  async reserve(action:Action){
   for(;next<=qualificationInvocationLimit;){
    if(now()+120_000>=scope.deadline)throw Error('Qualification invocation deadline reached');
    const number=next++;
    let ticket;
    try{ticket=await open(join(directory,name(number)),'wx',0o600);}
    catch(error){
     if((error as NodeJS.ErrnoException).code==='EEXIST')continue;
     throw error;
    }
    try{await ticket.writeFile(action+'\n');await ticket.sync();}
    finally{await ticket.close();}
    await syncDirectory(directory);
    return number;
   }
   throw Error('Qualification invocation allowance exhausted; stop replay and clean up');
  },
 };
}
