import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { prepareBaseLedgerInstallCommand, prepareBaseLedgerWriterEvidence, verifyBaseLedgerAdmission } from '../src/base-ledger-admission.ts';
import { collectRunningBaseLedgerAwsReadback } from '../src/base-ledger-aws-readback.ts';
import { observeHostedBaseLedgerOpening } from '../src/base-ledger-opening.ts';
import { requireBaseLedgerManagedCredential } from '../src/base-ledger-restore-audit.ts';
import { metadataCaSha256 } from '../src/metadata-iam.ts';
import { baseLegalFiles } from '../src/base-launch-legal.ts';
import { baseRecoveryFiles, type BaseRecoveryDocuments } from '../src/base-launch-recovery.ts';
import { HttpsBaseReserveCustodyReader, HttpsBaseSettlementReader, parseRpcHeaders } from '../src/chain-rpc.ts';
import { gates, maximumGateEvidenceBytes } from '../src/release.ts';

const hash=/^[a-f0-9]{64}(?![\s\S])/;
const [bundle,expectedLaunchTrustDigest,expectedWriterTrustDigest,expectedReadbackDigest,report,mode,caPath,...extra]=process.argv.slice(2);
const opening=mode==='--reconcile-opening'&&Boolean(caPath)&&extra.length===0;
if((process.argv.length!==7&&!opening)||!bundle||!expectedLaunchTrustDigest||!hash.test(expectedLaunchTrustDigest)||
 !expectedWriterTrustDigest||!hash.test(expectedWriterTrustDigest)||!expectedReadbackDigest||!hash.test(expectedReadbackDigest)||
 !report?.endsWith('.json')){
 console.error('Usage: node scripts/verify-base-ledger-admission.ts private-bundle trusted-launch-sha256 trusted-writer-sha256 trusted-aws-readback-sha256 new-report.json [--reconcile-opening rds-ca.pem]');
 process.exitCode=2;
} else try{
 const load=async(name:string,max=maximumGateEvidenceBytes)=>{
  const f=await open(join(bundle,name),constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const stat=await f.stat();
   if(!stat.isFile()||stat.size<1||stat.size>max)throw Error('Invalid private release document');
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
  const config=headers?{sourceId,endpoint,headers}:{sourceId,endpoint};
  const settlement=new HttpsBaseSettlementReader(config),custody=new HttpsBaseReserveCustodyReader(config);
  return {sourceId,request(method:Parameters<typeof settlement.request>[0]|'eth_getStorageAt',params:unknown[]){
   return method==='eth_getStorageAt'?custody.request(method,params):settlement.request(method,params);
  }};
 };
 const [permit,writerTrustBytes,deployment,approvals,launchTrustBytes,activationArchiveBytes,runtimeManifest,entries,awsReadbackBytes,
  terms,schedule,classification,reserveRights,recoveryDocuments]=
  await Promise.all([object('ledger-install-permit.json'),load('ledger-writer-trust.json'),object('deployment.json'),
   object('approvals.json'),load('trust-registry.json'),load('activation-archive.json'),load('runtime-contracts.json'),
   Promise.all(gates.map(async gate=>[gate,await load(`${gate}.manifest`)] as const)),load('paused-aws-readback.json'),
   load(baseLegalFiles.terms),load(baseLegalFiles.schedule),load(baseLegalFiles.classification),load(baseLegalFiles.reserveRights),
   Promise.all(Object.entries(baseRecoveryFiles).map(async ([role,name])=>[role,await load(name,8192)] as const))]);
 if(createHash('sha256').update(awsReadbackBytes).digest('hex')!==expectedReadbackDigest)throw Error('AWS observation archive changed');
 const first=reader('FIRST'),second=reader('SECOND');
 const admission=await verifyBaseLedgerAdmission({permit,writerTrustBytes,expectedWriterTrustDigest,deployment,approvals,
  gateEvidence:Object.fromEntries(entries),launchTrustBytes,expectedLaunchTrustDigest,activationArchiveBytes,runtimeManifest,
  legalDocuments:{terms,schedule,classification,reserveRights},recoveryDocuments:Object.fromEntries(recoveryDocuments) as BaseRecoveryDocuments,
  first,second});
 if(opening){
  const ca=await readFile(caPath!);
  if(createHash('sha256').update(ca).digest('hex')!==metadataCaSha256||
     ['PGHOST','PGHOSTADDR','PGOPTIONS','PGPASSWORD','PGSERVICE','PGSERVICEFILE','PGSSLMODE'].some(key=>process.env[key]!==undefined)||
     process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error('Opening audit requires the pinned RDS CA and direct TLS credentials');
  const aws=(...args:string[])=>JSON.parse(execFileSync('aws',[...args,'--region','us-east-1','--no-cli-pager','--output','json'],{
    encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20_000,maxBuffer:64_000,
  }));
  const target=admission.scope;
  const runningAwsReadback=collectRunningBaseLedgerAwsReadback(aws,{...target,authorizationId:admission.authorizationId});
  let pool:Pool|undefined;
  try{
   const evidence=await observeHostedBaseLedgerOpening({admission,first,second,runtimeManifest,activationArchiveBytes,
    initialReadbackDigest:expectedReadbackDigest,runningAwsReadback,async connect(){
     const instances=aws('rds','describe-db-instances','--db-instance-identifier','orio-base-ledger-prod').DBInstances;
     const db=instances?.[0];
     if(instances?.length!==1||db?.DBInstanceArn!==target.databaseArn||db?.DbiResourceId!==target.databaseResourceId||
        db?.Endpoint?.Address!==target.databaseHost||db?.Endpoint?.Port!==5432||db?.DBName!==target.databaseName||
        db?.MasterUsername!=='orio_base_admin'||db?.DBInstanceStatus!=='available'||db?.PubliclyAccessible!==false||
        db?.StorageEncrypted!==true)throw Error('Exact physical opening database changed');
     const {arn}=requireBaseLedgerManagedCredential(db.MasterUserSecret);
     const response=aws('secretsmanager','get-secret-value','--secret-id',arn,'--version-stage','AWSCURRENT');
     if(response.ARN!==arn||!Array.isArray(response.VersionStages)||!response.VersionStages.includes('AWSCURRENT'))
      throw Error('Unexpected managed opening credential');
     const record=JSON.parse(response.SecretString);
     if(record?.username!=='orio_base_admin'||typeof record.password!=='string'||!record.password)
      throw Error('Unexpected opening audit database identity');
     pool=new Pool({host:target.databaseHost,database:target.databaseName,port:5432,user:record.username,
      password:record.password,ssl:{ca:ca.toString('utf8'),rejectUnauthorized:true},max:1,connectionTimeoutMillis:5000,
      query_timeout:15000,options:'-c default_transaction_read_only=on'});
     return pool.connect();
    }});
   await writeFile(report,JSON.stringify({evidence,runningAwsReadback},null,2)+'\n',{flag:'wx',mode:0o600});
   console.log('Wrote private hosted ledger reconciliation evidence.');
  }finally{await pool?.end();}
 }else{
  const installation=prepareBaseLedgerInstallCommand(admission,awsReadbackBytes,expectedReadbackDigest);
  const writerEvidence=prepareBaseLedgerWriterEvidence(admission,activationArchiveBytes,runtimeManifest);
  await writeFile(report,JSON.stringify({admission,installation,writerEvidence},null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Signed installation scope and paused AWS readback verified. No installation or ledger write occurred.');
 }
}catch{
 console.error(opening?'No opening reconciliation report created. Check the signed installation, AWS identity, TLS and finalized cursor.':
  'No installation report created: verify the signed scope, private evidence, providers, and paused AWS readback.');
 process.exitCode=1;
}
