import { constants } from 'node:fs';
import { open,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpsBaseTreasuryReader,parseRpcHeaders } from '../src/chain-rpc.ts';
import { draftBaseGasTreasuryDeposit,readBaseGasFundingApproval } from '../src/base-gas-treasury-funding.ts';
import { prepareBaseCompanyGasAccounting } from '../src/base-gas-treasury-accounting.ts';
import { probeHostedBaseTreasuryPrivileges,recordHostedBaseTreasuryCredit,stageHostedBaseTreasuryCredit } from '../src/base-gas-treasury-hosted.ts';
import { hostedTreasuryConnection,readHostedTreasuryTarget,readPinnedTreasuryArtifact,treasuryCreditLogin,treasuryStageLogin } from '../src/base-gas-treasury-runtime.ts';

const [bundle,expectedTrustDigest,out,...tail]=process.argv.slice(2);
const pinned=(value:string|undefined):value is string=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value);
const rotationAt=tail.indexOf('--rotation-opening');
const rotation=rotationAt>=0?tail.slice(rotationAt):null;
const command=rotation?tail.slice(0,rotationAt):tail;
const [mode,transactionHash,logIndex,stageFlag,targetDigest]=command;
const checking=mode==='--verify-receipt';
const staging=checking&&command.length===5&&stageFlag==='--stage-hosted'&&pinned(targetDigest)&&rotation!==null;
const posting=mode==='--post-hosted'&&command.length===2&&pinned(transactionHash)&&!rotation;
const probe=mode==='--probe-hosted'&&command.length===2&&!rotation&&(transactionHash==='stage'||transactionHash==='post')?transactionHash:null;
let commitAttempted=false;
if(!bundle||!pinned(expectedTrustDigest)||!out?.endsWith('.json')||
 !(command.length===0||checking&&transactionHash&&logIndex&&(command.length===3||staging)||posting||probe)||
 rotation&&(rotation.length!==2||!pinned(rotation[1]))){
 console.error('Usage: node scripts/prepare-base-gas-treasury.ts private-bundle trusted-treasury-registry-sha256 new-report.json [--verify-receipt tx-hash log-index [--stage-hosted target-sha256]] [--rotation-opening opening-report-sha256]');
 console.error('Posting: node scripts/prepare-base-gas-treasury.ts private-bundle target-sha256 new-report.json --post-hosted stage-report-sha256');
 console.error('Permission check: node scripts/prepare-base-gas-treasury.ts private-bundle target-sha256 new-report.json --probe-hosted stage|post');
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
 if(probe){
  const target=readHostedTreasuryTarget(await read('treasury-target.json',16_384),expectedTrustDigest);
  const connection=hostedTreasuryConnection(target,probe==='stage'?treasuryStageLogin:treasuryCreditLogin,await read('rds-ca.pem'));
  try{
   const result=await probeHostedBaseTreasuryPrivileges(probe,connection.connect);
   await writeFile(out,JSON.stringify({...result,targetSha256:expectedTrustDigest},null,2)+'\n',{flag:'wx',mode:0o600});
   console.log('Verified the scoped private database login in a read-only session.');
  }finally{await connection.close();}
 }else if(posting){
  const target=readHostedTreasuryTarget(await read('treasury-target.json',16_384),expectedTrustDigest);
  const stage=readPinnedTreasuryArtifact(await read('treasury-stage-report.json',16_384),transactionHash) as
   Awaited<ReturnType<typeof stageHostedBaseTreasuryCredit>>&{targetSha256:string};
  if(stage?.status!=='HOSTED_COMPANY_GAS_CREDIT_STAGED'||stage.targetSha256!==expectedTrustDigest||
     stage.ledgerPosted!==false||stage.financialExecutionEnabled!==false)throw Error('Invalid bound Treasury stage report');
  const connection=hostedTreasuryConnection(target,treasuryCreditLogin,await read('rds-ca.pem'));
  const output=await open(out,'wx',0o600);
  try{
   commitAttempted=true;
   const receipt=await recordHostedBaseTreasuryCredit(stage,connection.connect);
   await output.writeFile(JSON.stringify({...receipt,targetSha256:expectedTrustDigest},null,2)+'\n');
   console.log('Recorded the exact company Gas Treasury journal. Financial execution stays paused.');
  }finally{await Promise.all([connection.close(),output.close()]);}
 }else{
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
  if(staging&&transactionHash&&logIndex){
   const target=readHostedTreasuryTarget(await read('treasury-target.json',16_384),targetDigest);
   const connection=hostedTreasuryConnection(target,treasuryStageLogin,await read('rds-ca.pem'));
   const output=await open(out,'wx',0o600);
   try{
    commitAttempted=true;
    const stage=await stageHostedBaseTreasuryCredit({...evidence,transactionHash,logIndex},target,connection.connect);
    await output.writeFile(JSON.stringify({...stage,targetSha256:targetDigest},null,2)+'\n');
    console.log('Staged the verified company Gas Treasury command. No journal was posted.');
   }finally{await Promise.all([connection.close(),output.close()]);}
  }else{
   const result=checking&&transactionHash&&logIndex?await prepareBaseCompanyGasAccounting({...evidence,transactionHash,logIndex}):
    await draftBaseGasTreasuryDeposit(evidence);
   await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
   console.log(checking?'Finalized Base Gas Treasury evidence matched; no ledger or funds were touched.':
    'Wrote unsigned Base Gas Treasury draft. No transaction was signed or submitted.');
  }
 }
}catch{
 console.error(commitAttempted?'Treasury operation or output requires reconciliation. Retry only the exact operation with a new report path.':
  'Treasury operation stopped before any ledger changes. Verify the approved artifacts, target and private transport.');
 process.exitCode=1;
}
