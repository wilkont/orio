import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { observeBaseSettlement,verifyObservedBaseSettlement } from '../src/base-settlement-observer.ts';
import { rehearseBaseAccounting } from '../src/base-shadow-accounting.ts';
import type { BaseShadowFact } from '../src/base-shadow-accounting.ts';
import { HttpsBaseSettlementReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { maximumRuntimeManifestBytes } from '../src/runtime-contract-evidence.ts';

const [archive,archiveDigest,contractSetDigest,manifest,action,transactionHash,logIndex,singleOut]=process.argv.slice(2);
const rehearsal=action==='rehearse',out=rehearsal?logIndex:singleOut;
const single=action==='execution'||action==='payout';
const digest=/^[a-f0-9]{64}(?![\s\S])/;
if(!archive?.endsWith('.json')||!manifest?.endsWith('.json')||!out?.endsWith('.json')||
  !archiveDigest||!digest.test(archiveDigest)||!contractSetDigest||!digest.test(contractSetDigest)||!transactionHash||!logIndex||
  !(single&&process.argv.length===10||rehearsal&&process.argv.length===9&&transactionHash.endsWith('.json'))){
 console.error('Usage: node scripts/observe-base-settlement.ts archive.json trusted-archive-sha256 approved-contract-set-sha256 runtime-contracts.json (execution|payout tx-hash log-index | rehearse receipts.json) new-proof.json');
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
  const archiveBytes=await read(archive);
  if(createHash('sha256').update(archiveBytes).digest('hex')!==archiveDigest)throw Error('Untrusted activation archive');
  const scope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(archiveBytes));
  if(scope.contractSetDigest!==contractSetDigest)throw Error('Activation archive differs from trusted release');
  const first=reader('FIRST'),second=reader('SECOND');
  const common={deployment:scope.deployment,activation:scope.activation,contractSetDigest,
   runtimeManifest:await read(manifest),first,second};
  const evidence=await (async()=>{
   if(single)return observeBaseSettlement({...common,receipt:{action,transactionHash,logIndex}});
   const selected:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await read(transactionHash)));
   if(!Array.isArray(selected)||selected.length===0||selected.length>12)throw Error('Invalid rehearsal batch size');
   const batch:BaseShadowFact[]=[];
   let checkpoint:{blockNumber:string;blockHash:string}|undefined;
   for(const receipt of selected){
    if(!receipt||typeof receipt!=='object'||Object.keys(receipt).sort().join(',')!=='action,logIndex,transactionHash')
     throw Error('Invalid rehearsal receipt coordinates');
    const {observation,fact}=await verifyObservedBaseSettlement({...common,receipt});
    if(checkpoint&&observation.checkpoint.blockHash!==checkpoint.blockHash)throw Error('Rehearsal requires one common finalized checkpoint');
    checkpoint=observation.checkpoint;
    batch.push(fact);
   }
   return {...rehearseBaseAccounting(common.deployment,batch,new Date().toISOString()),checkpoint,contractSetDigest};
  })();
  await writeFile(out,JSON.stringify(evidence,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(rehearsal?'Base accounting rehearsed in memory; no journal posted.':'Finalized Base settlement observed; no journal posted.');
 }catch{
  console.error('No settlement proof created: check the approved activation, manifest, providers and finalized receipt.');
  process.exitCode=1;
 }
}
