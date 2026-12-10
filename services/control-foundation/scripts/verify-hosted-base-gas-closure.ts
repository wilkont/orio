import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpsBaseTreasuryReader, parseRpcHeaders } from '../src/chain-rpc.ts';
import { prepareHostedGasClosureCommand } from '../src/base-gas-hosted-admission.ts';

type Request=Parameters<typeof prepareHostedGasClosureCommand>[0];
const [bundle,expectedTrustSha256,expectedTargetSha256,output,...extra]=process.argv.slice(2);
const shaPattern=/^[a-f0-9]{64}(?![\s\S])/;

if(!bundle||!expectedTrustSha256||!expectedTargetSha256||!shaPattern.test(expectedTrustSha256)||
   !shaPattern.test(expectedTargetSha256)||!output?.endsWith('.json')||extra.length){
 console.error('Usage: node scripts/verify-hosted-base-gas-closure.ts private-bundle trusted-key-sha256 target-sha256 new-report.json');
 process.exitCode=2;
}else try{
 const read=async(name:string,maximum:number)=>{
  const fd=await open(join(bundle,name),constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const stat=await fd.stat();
   if(!stat.isFile()||stat.size<1||stat.size>maximum)throw Error('Invalid private gas closure input');
   const buffer=Buffer.alloc(stat.size+1);
   let offset=0;
   while(offset<buffer.length){
    const {bytesRead}=await fd.read(buffer,offset,buffer.length-offset,offset);
    if(!bytesRead)break;
    offset+=bytesRead;
   }
   if(offset!==stat.size)throw Error('Private gas closure input changed during read');
   return buffer.subarray(0,offset);
  }finally{await fd.close();}
 };
 const [key,scope,permit,observed,runtimeManifest]=await Promise.all([
  read('closure-approver.pem',8192),read('closure-target.json',16_384),read('closure-approval.json',16_384),
  read('company-bundle-receipt.json',65_536),read('runtime-contracts.json',65_536),
 ]);
 if(createHash('sha256').update(scope).digest('hex')!==expectedTargetSha256)throw Error('Untrusted hosted gas target');
 const parse=(bytes:Buffer):unknown=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 const approval=parse(permit) as Request['approval'];
 const receipt=parse(observed) as Request['receipt'];
 const target=parse(scope) as Request['target'];
 const reader=(slot:'FIRST'|'SECOND')=>{
  const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
  if(!endpoint)throw Error('Missing approved evidence provider');
  const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
  return new HttpsBaseTreasuryReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint},
   {sender:receipt.relayerAddress,transactionHash:approval.transactionHash});
 };
 const result=await prepareHostedGasClosureCommand({first:reader('FIRST'),second:reader('SECOND'),receipt,approval,target,
  publicKeyPem:key,expectedTrustSha256,runtimeManifest});
 await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log('Verified the hosted gas closure evidence. The ledger was not modified.');
}catch{
 console.error('No report written. Verify the authorized target, receipt evidence and provider configuration.');
 process.exitCode=1;
}
