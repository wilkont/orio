import { constants } from 'node:fs';
import { open,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpsBaseTreasuryReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { draftBaseGasTreasuryDeposit,readBaseGasFundingApproval } from '../src/base-gas-treasury-funding.ts';
import { prepareBaseCompanyGasAccounting } from '../src/base-gas-treasury-accounting.ts';

const [bundle,expectedTrustDigest,out,...tail]=process.argv.slice(2);
const rotationAt=tail.indexOf('--rotation-opening');
const rotation=rotationAt>=0?tail.slice(rotationAt):null;
const [mode,transactionHash,logIndex]=rotation?tail.slice(0,rotationAt):tail;
const checking=mode==='--verify-receipt';
if(!bundle||!expectedTrustDigest||!/^[a-f0-9]{64}(?![\s\S])/.test(expectedTrustDigest)||!out?.endsWith('.json')||
 !((rotation?rotationAt:tail.length)===0||checking&&(rotation?rotationAt:tail.length)===3&&transactionHash&&logIndex)||
 rotation&&(rotation.length!==2||!/^[a-f0-9]{64}(?![\s\S])/.test(rotation[1]??''))){
 console.error('Usage: node scripts/prepare-base-gas-treasury.ts private-bundle trusted-treasury-registry-sha256 new-report.json [--verify-receipt tx-hash log-index] [--rotation-opening opening-report-sha256]');
 process.exitCode=2;
}else try{
 const read=async(name:string,max=1048576)=>{
  const fd=await open(join(bundle,name),constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const stat=await fd.stat();
   if(!stat.isFile()||stat.size<1||stat.size>max)throw Error('Invalid private treasury artifact');
   const bytes=Buffer.alloc(stat.size+1);
   let offset=0;
   while(offset<bytes.length){
    const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
    if(!bytesRead)break;
    offset+=bytesRead;
   }
   if(offset!==stat.size)throw Error('Private treasury artifact changed during read');
   return bytes.subarray(0,offset);
  }finally{await fd.close();}
 };
 const json=async(name:string)=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await read(name)));
 const [approval,trust,deployment,runtimeManifest]=await Promise.all([json('gas-treasury-funding-permit.json'),
  read('treasury-trust-registry.json'),json('deployment.json'),read('runtime-contracts.json',65536)]);
 const {permit}=readBaseGasFundingApproval(approval,trust,expectedTrustDigest);
 const reader=(slot:'FIRST'|'SECOND')=>{
  const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
  if(!endpoint)throw Error('Missing approved evidence provider');
  const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
  return new HttpsBaseTreasuryReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint},
   {sender:permit.sender,...(checking&&transactionHash?{transactionHash}:{})});
 };
 const rotationOpening=rotation?{bytes:await read('rotation-opening.json',65_536),sha256:rotation[1]!}:null;
 const evidence={approval,trust,expectedTrustDigest,deployment,runtimeManifest,first:reader('FIRST'),second:reader('SECOND'),
  ...(rotationOpening?{rotationOpening}:{})};
 const result=checking&&transactionHash&&logIndex?await prepareBaseCompanyGasAccounting({...evidence,transactionHash,logIndex}):
  await draftBaseGasTreasuryDeposit(evidence);
 await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(checking?'Finalized Base Gas Treasury evidence matched; no ledger or funds were touched.':
  'Wrote unsigned Base Gas Treasury draft. No transaction was signed or submitted.');
}catch{
 console.error('No treasury report created: verify the signed funding scope, exact release, providers and transaction evidence.');
 process.exitCode=1;
}
