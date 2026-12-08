import { constants } from 'node:fs';
import { open,writeFile } from 'node:fs/promises';
import { HttpsBaseReserveCustodyReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { observeBaseReserveCustody } from '../src/base-reserve-custody.ts';
import { maximumRuntimeManifestBytes } from '../src/runtime-contract-evidence.ts';

const [manifest,contractSetDigest,report]=process.argv.slice(2);
if(process.argv.length!==5||!manifest||!contractSetDigest||!/^[a-f0-9]{64}(?![\s\S])/.test(contractSetDigest)||!report?.endsWith('.json')){
 console.error('Usage: node scripts/observe-base-reserve.ts private-runtime-manifest.json approved-contract-set-sha256 new-private-report.json');
 process.exitCode=2;
}else try{
 const fd=await open(manifest,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 let runtimeManifest:Buffer;
 try{
  const st=await fd.stat();
  if(!st.isFile()||st.size===0||st.size>maximumRuntimeManifestBytes)throw Error('Invalid runtime manifest');
  const bytes=Buffer.alloc(st.size+1);
  let offset=0;
  while(offset<bytes.length){
   const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
   if(!bytesRead)break;
   offset+=bytesRead;
  }
  if(offset!==st.size)throw Error('Runtime manifest changed during read');
  runtimeManifest=bytes.subarray(0,offset);
 }finally{await fd.close();}
 const reader=(slot:'FIRST'|'SECOND')=>{
  const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
  if(!endpoint)throw Error('Missing independently configured reserve evidence provider');
  const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
  return new HttpsBaseReserveCustodyReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint});
 };
 const observation=await observeBaseReserveCustody({contractSetDigest,runtimeManifest,first:reader('FIRST'),second:reader('SECOND')});
 await writeFile(report,JSON.stringify(observation,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(`Wrote ${observation.status}; no ledger, reserve or financial operation changed.`);
}catch{
 console.error('No reserve observation created: verify the exact deployment, native USDC implementation, providers and finalized scope.');
 process.exitCode=1;
}
