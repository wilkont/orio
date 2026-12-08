import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareBaseLedgerInstallCommand, prepareBaseLedgerWriterEvidence, verifyBaseLedgerAdmission } from '../src/base-ledger-admission.ts';
import { baseLegalFiles } from '../src/base-launch-legal.ts';
import { HttpsBaseSettlementReader, parseRpcHeaders } from '../src/chain-rpc.ts';
import { gates, maximumGateEvidenceBytes } from '../src/release.ts';

const hash=/^[a-f0-9]{64}(?![\s\S])/;
const [bundle,expectedLaunchTrustDigest,expectedWriterTrustDigest,expectedReadbackDigest,report]=process.argv.slice(2);
if(process.argv.length!==7||!bundle||!expectedLaunchTrustDigest||!hash.test(expectedLaunchTrustDigest)||
 !expectedWriterTrustDigest||!hash.test(expectedWriterTrustDigest)||!expectedReadbackDigest||!hash.test(expectedReadbackDigest)||
 !report?.endsWith('.json')){
 console.error('Usage: node scripts/verify-base-ledger-admission.ts private-bundle trusted-launch-sha256 trusted-writer-sha256 trusted-aws-readback-sha256 new-report.json');
 process.exitCode=2;
} else try{
 const load=async(name:string)=>{
  const f=await open(join(bundle,name),constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const stat=await f.stat();
   if(!stat.isFile()||stat.size<1||stat.size>maximumGateEvidenceBytes)throw Error('Invalid private release document');
   const bytes=Buffer.alloc(stat.size+1);
   let read=0;
   while(read<bytes.length){
    const {bytesRead}=await f.read(bytes,read,bytes.length-read,read);
    if(!bytesRead)break;
    read+=bytesRead;
   }
   if(read!==stat.size)throw Error('Private release document changed during read');
   return bytes.subarray(0,read);
  }finally{await f.close();}
 };
 const object=async(name:string)=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await load(name)));
 const reader=(slot:'FIRST'|'SECOND')=>{
  const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
  if(!endpoint)throw Error('Missing evidence provider');
  const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
  return new HttpsBaseSettlementReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint});
 };
 const [permit,writerTrustBytes,deployment,approvals,launchTrustBytes,activationArchiveBytes,runtimeManifest,entries,awsReadbackBytes,
  terms,schedule,classification,reserveRights]=
  await Promise.all([object('ledger-install-permit.json'),load('ledger-writer-trust.json'),object('deployment.json'),
   object('approvals.json'),load('trust-registry.json'),load('activation-archive.json'),load('runtime-contracts.json'),
   Promise.all(gates.map(async gate=>[gate,await load(`${gate}.manifest`)] as const)),load('paused-aws-readback.json'),
   load(baseLegalFiles.terms),load(baseLegalFiles.schedule),load(baseLegalFiles.classification),load(baseLegalFiles.reserveRights)]);
 if(createHash('sha256').update(awsReadbackBytes).digest('hex')!==expectedReadbackDigest)throw Error('AWS observation archive changed');
 const admission=await verifyBaseLedgerAdmission({permit,writerTrustBytes,expectedWriterTrustDigest,deployment,approvals,
  gateEvidence:Object.fromEntries(entries),launchTrustBytes,expectedLaunchTrustDigest,activationArchiveBytes,runtimeManifest,
  legalDocuments:{terms,schedule,classification,reserveRights},first:reader('FIRST'),second:reader('SECOND')});
 const installation=prepareBaseLedgerInstallCommand(admission,awsReadbackBytes,expectedReadbackDigest);
 const writerEvidence=prepareBaseLedgerWriterEvidence(admission,activationArchiveBytes,runtimeManifest);
 await writeFile(report,JSON.stringify({admission,installation,writerEvidence},null,2)+'\n',{flag:'wx',mode:0o600});
 console.log('Signed installation scope and paused AWS readback verified. No installation or ledger write occurred.');
}catch{
 console.error('No installation report created: verify the signed scope, private evidence, providers, and paused AWS readback.');
 process.exitCode=1;
}
