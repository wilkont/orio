import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { collectPausedBaseLedgerAwsReadback } from '../src/base-ledger-aws-readback.ts';

const [functionVersionArn,databaseResourceId,databaseHost,codeSha256Base64,authorizationId,output,...extra]=process.argv.slice(2);
if(!functionVersionArn||!databaseResourceId||!databaseHost||!codeSha256Base64||!authorizationId||!output?.endsWith('.json')||extra.length){
 console.error('Usage: node scripts/collect-base-ledger-aws-readback.ts writer-version-arn db-resource-id db-host code-sha256-base64 install-authorization-id new-private-report.json');
 process.exitCode=2;
}else try{
 const aws=(...args:string[])=>JSON.parse(execFileSync('aws',[...args,'--region','us-east-1','--no-cli-pager','--output','json'],{
  encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20_000,maxBuffer:64_000,
 }));
 const evidence=collectPausedBaseLedgerAwsReadback(aws,{functionVersionArn,databaseResourceId,databaseHost,codeSha256Base64,authorizationId});
 const bytes=JSON.stringify(evidence,null,2)+'\n';
 await writeFile(output,bytes,{flag:'wx',mode:0o600});
 console.log(`Paused AWS readback SHA-256 ${createHash('sha256').update(bytes).digest('hex')}`);
}catch{
 console.error('No report written. Check the AWS session, pinned target, paused writer state, and unused private output path.');
 process.exitCode=1;
}
