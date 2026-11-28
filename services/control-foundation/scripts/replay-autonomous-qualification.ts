import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {observeQualificationReplay} from '../src/autonomous-replay-qualification.ts';

const account='720232346199',region='us-east-1';
const [mode,fn,code,expires,out]=process.argv.slice(2);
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

if(mode!=='--approved-private-replay'||process.argv.length!==7||fn!=='orio-autonomous-import-q2'||
 !code||!/^[A-Za-z0-9+/]{43}=$/.test(code)||!out?.endsWith('.json')||!Number.isFinite(deadline)||deadline-Date.now()>86_400_000){
 throw Error('Supply approved function, code hash, deadline and new evidence path');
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
const deployment=JSON.parse(env.ORIO_AUTONOMOUS_DEPLOYMENT??'{}');
const addresses={
 controller:'0x60d03014c3cbad5667c087310294e1577721739f',
 currency:'0xe03e56c535ce827980d6096be1cff7301c50351a',
 vault:'0x672ebf4808d62f2cbe8e5a37b20a9f1b2be66243',
 master:'0xbc13eeebbcf9879312c13de3a0db194f3289fbcf',
 claims:'0x5393a03b3925a39aacdca22883aa04d644133378',
 companyRecipient:'0xb1e1d791a518931042fed65778a2f8e11938eae1',
};
if(deployment.chainId!=='84532'||deployment.id!=='autonomous-q1'||deployment.deploymentBlock!=='63172720'||
 deployment.masterDecimals!==6||Object.entries(addresses).some(([field,value])=>deployment[field]?.toLowerCase()!==value)||
 env.ORIO_DATABASE_NAME!=='orio_control_qualification'||env.ORIO_DATABASE_USER!=='orio_autonomous_worker'||
 !/^orio-autonomous-qualification-q2\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/.test(env.ORIO_DATABASE_HOST??'')||
 env.ORIO_AUTONOMOUS_RPC_FIRST!=='https://sepolia.base.org'||env.ORIO_AUTONOMOUS_RPC_SECOND!=='https://base-sepolia-rpc.publicnode.com'){
 throw Error('Unexpected Base Sepolia replay identity');
}

// An exclusive report prevents reusing the same evidence path after an unknown outcome.
await writeFile(out,JSON.stringify({status:'STARTED',functionName:fn,codeSha256:code,startedAt:new Date().toISOString()})+'\n',{flag:'wx',mode:0o600});
const dir=await mkdtemp(join(tmpdir(),'orio-replay-response-'));
const receipt=join(dir,'reply.json');
try{
 const result=await observeQualificationReplay({checkWindow,wait:()=>pause(15_000),
  invoke:async()=>{
   const meta=aws('lambda','invoke','--function-name',fn,'--cli-read-timeout','100','--cli-binary-format','raw-in-base64-out',
    '--payload','{"action":"step"}',receipt);
   if(meta.StatusCode!==200||meta.FunctionError)throw Error('Private Lambda invocation failed');
   return JSON.parse(await readFile(receipt,'utf8'));
  },
  onImported:event=>console.log(JSON.stringify(event)),
 });
 if(!signerDisabled()||aws('lambda','get-function-configuration','--function-name',fn).CodeSha256!==code)
  throw Error('Signing controls or function code changed during qualification');
 await writeFile(out,JSON.stringify({...result,functionName:fn,codeSha256:code,checkedAt:new Date().toISOString()},null,2)+'\n');
 console.log(JSON.stringify(result));
}finally{await rm(dir,{recursive:true,force:true});}
