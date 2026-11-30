import { constants } from 'node:fs';
import { open,writeFile } from 'node:fs/promises';
import { previewFinalizedBaseGas } from '../src/base-gas-reconciliation.ts';
import { HttpsBaseSettlementReader,parseRpcHeaders } from '../src/chain-rpc.ts';

const [archive,out]=process.argv.slice(2);
if(process.argv.length!==4||!archive?.endsWith('.json')||!out?.endsWith('.json')){
 console.error('Usage: node scripts/preview-base-gas-reconciliation.ts private-reservation-archive.json new-preview.json');
 process.exitCode=2;
}else{
 try{
  const fd=await open(archive,constants.O_RDONLY|(constants.O_NONBLOCK??0));
  let input:Parameters<typeof previewFinalizedBaseGas>[2];
  try{
   const stat=await fd.stat();
   if(!stat.isFile()||stat.size<1||stat.size>65_536)throw Error('Unsupported reservation archive file');
   const data=Buffer.alloc(stat.size+1);let offset=0;
   while(offset<data.length){
    const {bytesRead}=await fd.read(data,offset,data.length-offset,offset);
    if(!bytesRead)break;
    offset+=bytesRead;
   }
   if(offset!==stat.size)throw Error('Reservation archive changed during read');
   input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,offset)));
  }finally{await fd.close();}
  const reader=(slot:'FIRST'|'SECOND')=>{
   const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
   if(!endpoint)throw Error('Missing receipt provider');
   const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
   return new HttpsBaseSettlementReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint});
  };
  const result=await previewFinalizedBaseGas(reader('FIRST'),reader('SECOND'),input);
  await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote read-only gas reconciliation preview. No balance changed.');
 }catch{
  console.error('No gas reconciliation preview created: check the committed quote, relayer identity and finalized receipts.');
  process.exitCode=1;
 }
}
