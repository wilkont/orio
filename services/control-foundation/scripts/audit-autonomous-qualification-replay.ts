import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { auditAutonomousQualificationReplay } from '../src/autonomous-replay-audit.ts';
import { metadataCaSha256 } from '../src/metadata-iam.ts';
import { maximumQuietReplayBatchSteps,qualificationSettlement } from '../src/autonomous-replay-fixture.ts';

const [mode, resourceId, replayPath, replaySha, caPath, report, expiry] = process.argv.slice(2);
const account='720232346199',region='us-east-1',instance='orio-autonomous-qualification-q2';
const worker='orio-autonomous-import-q2',user='orio_qualification_admin';
const deadline=Date.parse(expiry??'');
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const aws=(...args:string[])=>JSON.parse(execFileSync('aws',[...args,'--region',region,'--output','json','--no-cli-pager'],{
 encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000,maxBuffer:65536,
}));
let pool:Pool|undefined;
try {
 if(mode!=='--approved-paused-sepolia-audit'||process.argv.length!==9||!resourceId||!/^db-[A-Z0-9]+$/.test(resourceId)||
   !replayPath||!replaySha||!/^[a-f0-9]{64}$/.test(replaySha)||!caPath||!report||
   !Number.isFinite(deadline)||deadline-Date.now()>86400000||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')
   throw Error('Explicit audit identity and authorization window required');
 const checkWindow=()=>{if(deadline-Date.now()<120000)throw Error('Audit window closed');};
 checkWindow();
 const receiptBytes=await readFile(replayPath), ca=await readFile(caPath);
 if(sha(receiptBytes)!==replaySha||sha(ca)!==metadataCaSha256)throw Error('Untrusted replay receipt or CA');
 const replay=JSON.parse(receiptBytes.toString('utf8'));
 const checked=Date.parse(replay.checkedAt);
 if(replay.status!=='OBSERVED_EXPECTED_IMPORTS'||replay.databaseAuditRequired!==true||replay.functionName!==worker||
    replay.throughBlock!==qualificationSettlement.payout.blockNumber||replay.committedPayoutReplay?.state!=='COMMITTED_PAYOUT_REPLAYED'||
    replay.committedPayoutReplay?.journalSequence!==qualificationSettlement.payout.journalSequence||
    typeof replay.codeSha256!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(replay.codeSha256)||
    !Number.isFinite(checked)||checked>Date.now()||checked<deadline-86400000)throw Error('Unverified complete replay');
 if(aws('sts','get-caller-identity').Account!==account)throw Error('Unexpected AWS account');
 const [db]=aws('rds','describe-db-instances','--db-instance-identifier',instance).DBInstances;
 const host=db?.Endpoint?.Address, secretArn=db?.MasterUserSecret?.SecretArn;
 if(db?.DBInstanceArn!==`arn:aws:rds:${region}:${account}:db:${instance}`||db.DbiResourceId!==resourceId||
    db.Engine!=='postgres'||db.DBInstanceStatus!=='available'||db.MasterUsername!==user||db.StorageEncrypted!==true||
    db.PubliclyAccessible!==false||db.Endpoint?.Port!==5432||replay.databaseHost!==host||
    typeof host!=='string'||!/^orio-autonomous-qualification-q2\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/.test(host)||
    typeof secretArn!=='string'||!secretArn.startsWith(`arn:aws:secretsmanager:${region}:${account}:secret:rds!db-`)||
    db.MasterUserSecret.SecretStatus!=='active')throw Error('Disposable database identity or protections mismatched');
 function checkPaused(){
  const fn=aws('lambda','get-function-configuration','--function-name',worker);
  if(fn.FunctionArn!==`arn:aws:lambda:${region}:${account}:function:${worker}`||fn.CodeSha256!==replay.codeSha256||
     fn.Environment?.Variables?.ORIO_AUTONOMOUS_MODE!=='SCOPED_SEPOLIA_IAM'||fn.Environment.Variables.ORIO_DATABASE_HOST!==host||
     aws('lambda','get-function-concurrency','--function-name',worker).ReservedConcurrentExecutions!==0||
     aws('lambda','get-function-concurrency','--function-name','orio-spc-3-key-qualification').ReservedConcurrentExecutions!==0||
     aws('kms','describe-key','--key-id','479ae4e7-483e-4d17-8f46-232f08c5c6ee').KeyMetadata.KeyState!=='Disabled')
     throw Error('Qualification worker or signer not paused, or unexpected package');
 }
 checkPaused(); checkWindow();
 await writeFile(report,JSON.stringify({status:'AUDIT_STARTED',replaySha256:replaySha})+'\n',{flag:'wx',mode:0o600});
 // Refuse a CLI profile that would persist the secret in command history.
 const configuredHistory=spawnSync('aws',['configure','get','cli_history'],{
   encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
 });
 if(configuredHistory.error||configuredHistory.stderr?.trim()||!(configuredHistory.status===1&&!configuredHistory.stdout.trim()||
    configuredHistory.status===0&&configuredHistory.stdout.trim()==='disabled'))throw Error('AWS CLI history must be disabled');
 const secret=JSON.parse(aws('secretsmanager','get-secret-value','--secret-id',secretArn,'--version-stage','AWSCURRENT').SecretString);
 if(secret.username!==user||typeof secret.password!=='string'||!secret.password)throw Error('Unexpected isolated database credentials');
 pool=new Pool({host,port:5432,user,password:secret.password,database:'orio_control_qualification',max:1,
  connectionTimeoutMillis:5000,query_timeout:18000,options:'-c default_transaction_read_only=on -c lock_timeout=2000',
  ssl:{ca:ca.toString('utf8'),rejectUnauthorized:true}});
 const client=await pool.connect();
 let audit;
 try{audit=await auditAutonomousQualificationReplay(client);}
 finally{client.release();}
 const resumedDurableSteps=replay.resumedDurableSteps??0;
 const observedSteps=replay.observedSteps??replay.invocations;
 if(!Number.isInteger(replay.invocations)||replay.invocations<0||!Number.isInteger(resumedDurableSteps)||resumedDurableSteps<0||
  replay.invocations>2200||!Number.isInteger(observedSteps)||observedSteps<0||
  observedSteps>replay.invocations*maximumQuietReplayBatchSteps||
  resumedDurableSteps>audit.financialFacts+audit.quietRanges||
  observedSteps+resumedDurableSteps<audit.financialFacts+audit.quietRanges||observedSteps+resumedDurableSteps>2200)
  throw Error('Replay invocation count does not cover persisted scan history');
 checkPaused(); checkWindow();
 await writeFile(report,JSON.stringify({...audit,replaySha256:replaySha,codeSha256:replay.codeSha256,
  databaseResourceId:resourceId,payoutReplayVerified:true,checkedAt:new Date().toISOString()},null,2)+'\n',{mode:0o600});
 console.log(JSON.stringify({status:audit.status,financialExecutionEnabled:false}));
}catch{
 console.error('Private read-only replay audit stopped. Inspect qualification identity and logs without exposing credentials.');
 process.exitCode=1;
}finally{await pool?.end();}
