import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {observeQualificationReplay,verifyQualificationReplayOpening} from '../src/autonomous-replay-qualification.ts';
import {isQualificationSettlementDeployment,qualificationSettlement} from '../src/autonomous-replay-fixture.ts';
import {openQualificationInvocationBudget} from '../src/autonomous-invocation-budget.ts';
import {autonomousConfiguration} from '../src/finalized-autonomous.ts';

const account='720232346199',region='us-east-1';
const [mode,fn,code,expires,ledger,out]=process.argv.slice(2);
const deadline=Date.parse(expires??'');
const aws=(...args:string[])=>{
 try{
  const output=execFileSync('aws',[...args,'--region',region,'--no-cli-pager','--output','json'],{
   encoding:'utf8',timeout:105_000,stdio:['ignore','pipe','pipe'],maxBuffer:512*1024,
   env:{...process.env,AWS_MAX_ATTEMPTS:'1'},
  });
  return JSON.parse(output);
 }catch{throw Error('AWS request failed or its outcome is unknown. Inspect the isolated replay before retrying.');}
};

if(!['--approved-private-replay','--approved-private-replay-resume'].includes(mode??'')||process.argv.length!==8||fn!=='orio-autonomous-import-q2'||
 !code||!/^[A-Za-z0-9+/]{43}=$/.test(code)||!ledger||!out?.endsWith('.json')||!Number.isFinite(deadline)||deadline-Date.now()>86_400_000){
 throw Error('Supply approved function, code hash, deadline, invocation ledger directory and new evidence path');
}
const checkWindow=()=>{
 if(Date.now()+120_000>=deadline)throw Error('Qualification window does not leave time for an invocation');
};
checkWindow();
if(aws('sts','get-caller-identity').Account!==account)throw Error('Unexpected AWS account');
const signerDisabled=()=>aws('kms','describe-key','--key-id','479ae4e7-483e-4d17-8f46-232f08c5c6ee').KeyMetadata.KeyState==='Disabled'&&
 aws('lambda','get-function-concurrency','--function-name','orio-spc-3-key-qualification').ReservedConcurrentExecutions===0;
const config=aws('lambda','get-function-configuration','--function-name',fn);
if(config.FunctionArn!==`arn:aws:lambda:${region}:${account}:function:${fn}`||config.CodeSha256!==code||config.State!=='Active'||
 config.LastUpdateStatus!=='Successful'||config.Handler!=='src/autonomous-import-lambda-entry.handler'||
 config.Environment?.Variables?.ORIO_AUTONOMOUS_MODE!=='SCOPED_SEPOLIA_IAM'||!signerDisabled()||
 aws('lambda','get-function-concurrency','--function-name',fn).ReservedConcurrentExecutions!==1){
 throw Error('Qualification deployment, function or signing state did not match');
}
const env=config.Environment.Variables;
const deployment=autonomousConfiguration(JSON.parse(env.ORIO_AUTONOMOUS_DEPLOYMENT??'{}'));
if(!isQualificationSettlementDeployment(deployment)||
 env.ORIO_DATABASE_NAME!=='orio_control_qualification'||env.ORIO_DATABASE_USER!=='orio_autonomous_worker'||
 !/^orio-autonomous-qualification-q2\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/.test(env.ORIO_DATABASE_HOST??'')||
 env.ORIO_AUTONOMOUS_RPC_FIRST!=='https://sepolia.base.org'||env.ORIO_AUTONOMOUS_RPC_SECOND!=='https://base-sepolia-rpc.publicnode.com'){
 throw Error('Unexpected Base Sepolia replay identity');
}

const budget=await openQualificationInvocationBudget(ledger,{functionArn:config.FunctionArn,codeSha256:code,deadline},
 mode==='--approved-private-replay-resume');

// An exclusive report prevents reusing the same evidence path after an unknown outcome.
await writeFile(out,JSON.stringify({status:'STARTED',functionName:fn,codeSha256:code,startedAt:new Date().toISOString()})+'\n',{flag:'wx',mode:0o600});
const dir=await mkdtemp(join(tmpdir(),'orio-replay-response-'));
const receipt=join(dir,'reply.json');
try{
 const invoke=async(action:'replay-batch'|'verify-committed-payout'|'read-replay-progress')=>{
  const ticket=await budget.reserve(action);
  console.log(JSON.stringify({attempt:ticket,action}));
  checkWindow();
  const meta=aws('lambda','invoke','--function-name',fn,'--cli-read-timeout','100','--cli-binary-format','raw-in-base64-out',
   '--payload',JSON.stringify({action}),receipt);
  if(meta.StatusCode!==200||meta.FunctionError)throw Error('Private Lambda invocation failed');
  return JSON.parse(await readFile(receipt,'utf8'));
 };
 const opening=await verifyQualificationReplayOpening(checkWindow,()=>invoke('read-replay-progress'),
  mode==='--approved-private-replay-resume');
 console.log(JSON.stringify({status:'READ_ONLY_REPLAY_OPENING_VERIFIED'}));
 const result=await observeQualificationReplay({checkWindow,wait:()=>pause(15_000),
  invoke:()=>invoke('replay-batch'),
  onImported:event=>console.log(JSON.stringify(event)),
  resume:opening,
 });
 checkWindow();
 const replay=await invoke('verify-committed-payout');
 if(replay?.ok!==true||replay.result?.state!=='COMMITTED_PAYOUT_REPLAYED'||
  replay.result.journalSequence!==qualificationSettlement.payout.journalSequence)throw Error('Committed payout replay did not return the original journal');
 if(!signerDisabled()||aws('lambda','get-function-configuration','--function-name',fn).CodeSha256!==code)
  throw Error('Signing controls or function code changed during qualification');
 await writeFile(out,JSON.stringify({...result,committedPayoutReplay:replay.result,functionName:fn,codeSha256:code,
  databaseHost:env.ORIO_DATABASE_HOST,checkedAt:new Date().toISOString()},null,2)+'\n');
 console.log(JSON.stringify(result));
}finally{await rm(dir,{recursive:true,force:true});}
