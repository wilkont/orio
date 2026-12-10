import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { HttpsBaseTreasuryReader, parseRpcHeaders } from '../src/chain-rpc.ts';
import { hostedGasStager,prepareHostedGasClosureCommand,stageHostedGasClosureCommand } from '../src/base-gas-hosted-admission.ts';
import { hostedGasCloserScope } from '../src/base-gas-close-runtime.ts';
import { metadataCaSha256 } from '../src/metadata-iam.ts';

type Request=Parameters<typeof prepareHostedGasClosureCommand>[0];
const [bundle,expectedTrustSha256,expectedTargetSha256,output,...extra]=process.argv.slice(2);
const shaPattern=/^[a-f0-9]{64}(?![\s\S])/;
const staging=extra.length===1&&extra[0]==='--stage';
let staged=false;

if(!bundle||!expectedTrustSha256||!expectedTargetSha256||!shaPattern.test(expectedTrustSha256)||
   !shaPattern.test(expectedTargetSha256)||!output?.endsWith('.json')||(extra.length&&!staging)){
 console.error('Usage: node scripts/verify-hosted-base-gas-closure.ts private-bundle trusted-key-sha256 target-sha256 new-report.json [--stage]');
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
 const input={first:reader('FIRST'),second:reader('SECOND'),receipt,approval,target,
  publicKeyPem:key,expectedTrustSha256,runtimeManifest};
 const stage=async()=>{
  const ca=await read('rds-ca.pem',1_048_576);
  if(createHash('sha256').update(ca).digest('hex')!==metadataCaSha256||
     ['ORIO_DATABASE_URL','DATABASE_URL','PGPASSWORD','PGHOST','PGHOSTADDR','PGOPTIONS','PGSERVICE','PGSERVICEFILE','PGSSLMODE']
      .some(name=>process.env[name]!==undefined)||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')
    throw Error('Invalid private gas staging transport');
  const {database,region}=hostedGasCloserScope;
  const host=target.databaseHost,user=hostedGasStager,port=5432;
  const token=new Signer({hostname:host,port,username:user,region});
  const pool=new Pool({host,port,database,user,password:()=>token.getAuthToken(),max:1,
   ssl:{ca:ca.toString('utf8'),rejectUnauthorized:true},connectionTimeoutMillis:5_000,query_timeout:8_000,
   options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'});
  pool.on('error',()=>console.error('Private Base gas staging connection unavailable.'));
  try{
   const result=await stageHostedGasClosureCommand({...input,connect:()=>pool.connect()});
   staged=true;
   return result;
  }finally{await pool.end();}
 };
 const result=staging?await stage():await prepareHostedGasClosureCommand(input);
 await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(staging?'Staged the exact gas command and treasury evidence. No journal was posted.':
  'Verified the hosted gas closure evidence. The ledger was not modified.');
}catch{
 console.error(staged?'The gas command was staged but its report could not be written. Retry the exact approval with a new report path.':
  'No report written. Verify the authorized target, receipt evidence and provider configuration. If staging had an uncertain result, retry only the exact approval.');
 process.exitCode=1;
}
