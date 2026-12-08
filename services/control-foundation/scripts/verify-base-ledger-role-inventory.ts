import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { verifyBaseLedgerRoleInventory } from '../src/base-ledger-policy.ts';

const [physicalInstance,installerFile,installerDigest,writerFile,writerDigest,report]=process.argv.slice(2);
const hex=/^[a-f0-9]{64}(?![\s\S])/;
if(process.argv.length!==8||!physicalInstance||!/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(physicalInstance)||
 !installerFile||!installerDigest||!hex.test(installerDigest)||!writerFile||!writerDigest||!hex.test(writerDigest)||
 installerDigest===writerDigest||!report?.endsWith('.json')){
 console.error('Usage: node scripts/verify-base-ledger-role-inventory.ts approved-rds-physical-id installer.json trusted-sha256 writer.json trusted-sha256 new-private-report.json');
 process.exitCode=2;
}else try{
 const read=async(path:string)=>{
  const file=await open(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const st=await file.stat();
   if(!st.isFile()||st.size<1||st.size>262144)throw Error('Invalid private IAM inventory');
   const bytes=Buffer.alloc(st.size+1);
   let offset=0;
   while(offset<bytes.length){
    const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
    if(!bytesRead)break;
    offset+=bytesRead;
   }
   if(offset!==st.size)throw Error('IAM inventory changed during read');
   return bytes.subarray(0,offset);
  }finally{await file.close();}
 };
 const [installer,writer]=await Promise.all([read(installerFile),read(writerFile)]);
 const now=Date.now();
 const identities=[
  verifyBaseLedgerRoleInventory({identity:'installer',databaseResourceId:physicalInstance,bytes:installer,expectedEvidenceDigest:installerDigest,now}),
  verifyBaseLedgerRoleInventory({identity:'writer',databaseResourceId:physicalInstance,bytes:writer,expectedEvidenceDigest:writerDigest,now}),
 ];
 await writeFile(report,JSON.stringify({identities,awsRuntimePermissionVerified:false,financialExecutionEnabled:false},null,2)+'\n',{flag:'wx',mode:0o600});
 console.log('Both pinned IAM inventories matched. No roles or permissions changed.');
}catch{
 console.error('No IAM report created: verify the independently collected inventory, pinned digests, and physical database.');
 process.exitCode=1;
}
