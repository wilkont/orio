import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {observeBaseLedgerRestoreSnapshot,readBaseLedgerRestoreBaseline,requireBaseLedgerManagedCredential} from '../src/base-ledger-restore-audit.ts';
import {metadataCaSha256} from '../src/metadata-iam.ts';

const account='720232346199',region='us-east-1',source='orio-base-ledger-prod';
const identity=/^db-[A-Z0-9]{8,64}(?![\s\S])/;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const awsEnv: NodeJS.ProcessEnv={...process.env,
 AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true', AWS_STS_REGIONAL_ENDPOINTS:'regional'};
const aws=(...args:string[])=>JSON.parse(execFileSync('aws',[...args,'--region',region,'--output','json','--no-cli-pager'],
 {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000,maxBuffer:256000,env:awsEnv}));

let pool:Pool|undefined;
try{
 const [mode,metadataPath,metadataDigest,caPath,checkpointArg,output,baselinePath,baselineDigest,...extra]=process.argv.slice(2);
 const capture=mode==='--capture-paused-base-ledger-baseline';
 if((!capture&&mode!=='--audit-isolated-base-ledger-restore')||!metadataPath||!metadataDigest||!caPath||!checkpointArg||!output||
  (capture?(baselinePath!==undefined||baselineDigest!==undefined):(!baselinePath||!baselineDigest))||extra.length||
  process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||process.env.ORIO_BASE_LEDGER_AUDIT_PASSWORD!==undefined)
  throw Error('Explicit audit arguments and scoped managed credential access required');
 const checkpoint=new RegExp(`^arn:aws:rds:${region}:${account}:snapshot:orio-base-ledger-checkpoint-([a-f0-9]{12})$`).exec(checkpointArg);
 if(!checkpoint||checkpoint[0]!==checkpointArg)throw Error('Expected the exact restore checkpoint');
 const clone='orio-base-ledger-restore-'+checkpoint[1];
 const [bytes,ca]=await Promise.all([readFile(metadataPath),readFile(caPath)]);
 if(bytes.length>8192||digest(bytes)!==metadataDigest||digest(ca)!==metadataCaSha256)throw Error('Untrusted restore metadata or TLS CA');
 const evidence=JSON.parse(bytes.toString('utf8'));
 const sourceResourceId=capture?evidence.databaseResourceId:evidence.sourceResourceId;
 const expectedResourceId=capture?sourceResourceId:evidence.cloneResourceId;
 if(typeof sourceResourceId!=='string'||!identity.test(sourceResourceId)||typeof expectedResourceId!=='string'||!identity.test(expectedResourceId)||
  evidence.financialExecutionEnabled!==false||evidence.closedIngress!==true||evidence.tlsRequired!==true||
  (capture?evidence.status!=='PRIVATE_BASE_LEDGER_FOUNDATION_OBSERVED':evidence.status!=='PRIVATE_BASE_LEDGER_RESTORE_OBSERVED'||
   evidence.snapshotArn!==checkpointArg||sourceResourceId===expectedResourceId||evidence.cloneIdentifier!==clone))
  throw Error('Restore metadata identity did not verify');
 const baseline=baselinePath&&baselineDigest?readBaseLedgerRestoreBaseline(await readFile(baselinePath),baselineDigest,sourceResourceId,checkpointArg):undefined;
 if(aws('sts','get-caller-identity').Account!==account)throw Error('Unexpected AWS account');
 const instance=capture?source:clone;
 const databases=aws('rds','describe-db-instances','--db-instance-identifier',instance).DBInstances;
 const db=databases?.[0],host=db?.Endpoint?.Address;
 const expectedGroup=capture?evidence.databaseGroupId:evidence.cloneSecurityGroupId;
 if(databases?.length!==1||db.DBInstanceIdentifier!==instance||db.DBInstanceArn!==`arn:aws:rds:${region}:${account}:db:${instance}`||
  db.DbiResourceId!==expectedResourceId||db.DBInstanceStatus!=='available'||db.Engine!=='postgres'||db.StorageEncrypted!==true||
  db.PubliclyAccessible!==false||db.MasterUsername!=='orio_base_admin'||db.Endpoint?.Port!==5432||
  db.VpcSecurityGroups?.length!==1||db.VpcSecurityGroups[0]?.VpcSecurityGroupId!==expectedGroup||db.VpcSecurityGroups[0]?.Status!=='active'||
  typeof host!=='string'||!new RegExp(`^${instance}\\.[a-z0-9]+\\.${region}\\.rds\\.amazonaws\\.com(?![\\s\\S])`).test(host)||
  (capture?host!==evidence.databaseHost:db.KmsKeyId!==evidence.encryptionKeyArn||db.BackupRetentionPeriod!==0||db.MultiAZ!==false))
  throw Error('Unexpected physical restore audit target');

 const engineVersion=capture?evidence.databaseEngineVersion:evidence.postgresVersion;
 const hybrid=evidence.databaseTlsProfile==='TLS1.3_X25519MLKEM768';
 if(typeof engineVersion!=='string'||!new RegExp(hybrid?'^18[.][0-9]+$':'^17[.][0-9]+$').test(engineVersion)||
  db.EngineVersion!==engineVersion||(!hybrid&&evidence.databaseTlsProfile!==undefined)||
  (hybrid&&(typeof evidence.databaseParameterGroup!=='string'||
   !/^[a-z][a-z0-9-]{0,254}(?![\s\S])/.test(evidence.databaseParameterGroup)||
   db.DBParameterGroups?.length!==1||db.DBParameterGroups[0]?.DBParameterGroupName!==evidence.databaseParameterGroup||
   db.DBParameterGroups[0]?.ParameterApplyStatus!=='in-sync')))
  throw Error('Unexpected restore audit engine or TLS profile');
 const credential=requireBaseLedgerManagedCredential(db.MasterUserSecret,baseline?.sourceCredentialArnSha256);
 const response=aws('secretsmanager','get-secret-value','--secret-id',credential.arn,'--version-stage','AWSCURRENT');
 if(response.ARN!==credential.arn||!Array.isArray(response.VersionStages)||!response.VersionStages.includes('AWSCURRENT'))
  throw Error('Unexpected managed credential response');
 const secret=JSON.parse(response.SecretString);
 if(secret?.username!=='orio_base_admin'||typeof secret.password!=='string'||!secret.password)
  throw Error('Unexpected managed administrator identity');
 pool=new Pool({host,port:5432,user:'orio_base_admin',password:secret.password,database:'orio_base_ledger',max:1,connectionTimeoutMillis:5000,
  query_timeout:60000,ssl:{ca:ca.toString('utf8'),rejectUnauthorized:true,
   ...(hybrid?{minVersion:'TLSv1.3' as const,ecdhCurve:'X25519MLKEM768'}:{})},options:'-c default_transaction_read_only=on'});
 const client=await pool.connect();
 let snapshot;
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query('SET LOCAL search_path=pg_catalog');
  await client.query("SET LOCAL statement_timeout='55000ms'");
  await client.query("SET LOCAL lock_timeout='2000ms'");
  const session=(await client.query(`SELECT current_database() AS db,session_user AS role,current_user AS active_role,
   COALESCE((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
   (SELECT version FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls_version`)).rows[0];
  if(session?.db!=='orio_base_ledger'||session.role!=='orio_base_admin'||session.active_role!==session.role||session.tls!==true||
   (hybrid&&session.tls_version!=='TLSv1.3'))
   throw Error('Unexpected restore audit SQL session');
  snapshot=await observeBaseLedgerRestoreSnapshot(client,baseline?.snapshot);
 }finally{
  try{await client.query('ROLLBACK');}finally{client.release();}
 }
 const status=capture?'BASE_LEDGER_CHECKPOINT_BASELINE_RECORDED':'BASE_LEDGER_RESTORED_JOURNAL_MATCHED';
 const report={status,sourceResourceId,checkpointArn:checkpointArg,metadataSha256:metadataDigest,checkedAt:new Date().toISOString(),snapshot,
  sourceCredentialArnSha256:baseline?.sourceCredentialArnSha256??credential.arnSha256,
  ...(baseline?{cloneResourceId:expectedResourceId,baselineSha256:baselineDigest,cloneManagedSecretArn:credential.arn}:{}),
  ...(hybrid?{databaseTlsProfile:evidence.databaseTlsProfile}:{}),
  financialExecutionEnabled:false};
 await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(JSON.stringify({status,financialExecutionEnabled:false}));
}catch{
 console.error('Private restore audit stopped. Check the approved metadata, TLS identity and ledger checkpoint.');
 process.exitCode=1;
}finally{await pool?.end();}
