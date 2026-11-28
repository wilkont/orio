import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { observeBaseSettlement } from '../src/base-settlement-observer.ts';
import { HttpsBaseSettlementReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { maximumRuntimeManifestBytes } from '../src/runtime-contract-evidence.ts';

const [archive,contractSetDigest,manifest,action,transactionHash,logIndex,out]=process.argv.slice(2);
if(process.argv.length!==9||!archive?.endsWith('.json')||!manifest?.endsWith('.json')||!out?.endsWith('.json')||
  !contractSetDigest||!transactionHash||!logIndex||!(action==='payout'||action==='execution')){
 console.error('Usage: node scripts/observe-base-settlement.ts trusted-activation-archive.json approved-contract-set-sha256 runtime-contracts.json execution|payout tx-hash log-index new-proof.json');
 process.exitCode=2;
}else{
 try{
  const read=async(path:string)=>{
   const fd=await open(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
   try{
    const stat=await fd.stat();
    if(!stat.isFile()||stat.size===0||stat.size>maximumRuntimeManifestBytes)throw Error('Invalid evidence input');
    const data=Buffer.alloc(stat.size+1);let offset=0;
    while(offset<data.length){
     const {bytesRead}=await fd.read(data,offset,data.length-offset,offset);
     if(!bytesRead)break;
     offset+=bytesRead;
    }
    if(offset!==stat.size)throw Error('Evidence input changed during read');
    return data.subarray(0,offset);
   }finally{await fd.close();}
  };
  const reader=(slot:'FIRST'|'SECOND')=>{
   const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
   if(!endpoint)throw Error('Missing evidence provider');
   const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
   return new HttpsBaseSettlementReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint});
  };
  const scope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await read(archive)));
  if(scope.contractSetDigest!==contractSetDigest)throw Error('Activation archive differs from trusted release');
  const first=reader('FIRST'),second=reader('SECOND');
  const evidence=await observeBaseSettlement({deployment:scope.deployment,activation:scope.activation,contractSetDigest,
   runtimeManifest:await read(manifest),receipt:{action,transactionHash,logIndex},first,second});
  await writeFile(out,JSON.stringify(evidence,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Finalized Base settlement observed; no journal posted.');
 }catch{
  console.error('No settlement proof created: check the approved activation, manifest, providers and finalized receipt.');
  process.exitCode=1;
 }
}
