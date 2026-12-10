import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedFile } from './prepare-base-wallet-factory.mjs';
import { bindHostedBaseWalletAdmission } from '../sdk/base-wallet-live-admission.mjs';
import { privateBaseLedgerConnection } from '../../services/control-foundation/src/base-ledger-private-connection.ts';

const [bundle,scopeSha,referenceSha,report,...rest]=process.argv.slice(2);
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const sha=value=>createHash('sha256').update(value).digest('hex');
if(rest.length||!bundle||!digest.test(scopeSha??'')||!digest.test(referenceSha??'')||!report?.endsWith('.json')){
 console.error('Usage: node scripts/bind-hosted-base-wallet-admission.mjs private-bundle scope-sha256 reference-sha256 new-report.json');
 process.exitCode=2;
}else try{
 const read=async(name,expected)=>{
  const bytes=await boundedFile(join(bundle,name),16_384);
  if(sha(bytes)!==expected)throw Error('Untrusted wallet admission input');
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
 };
 const [scope,reference,ca]=await Promise.all([read('wallet-admission-scope.json',scopeSha),
  read('wallet-proof-reference.json',referenceSha),boundedFile(join(bundle,'rds-ca.pem'),1_048_576)]);
 if(scope?.account!=='720232346199'||scope.region!=='us-east-1'||scope.databaseResourceId!=='db-55IAG52KASAQVBJG27S3NAKUZM'||
    !digest.test(scope.contractSetDigest??'')||typeof scope.firstProvider!=='string'||typeof scope.secondProvider!=='string'||
    scope.firstProvider===scope.secondProvider)throw Error('Unexpected wallet admission runtime scope');
 const connection=privateBaseLedgerConnection(scope,'orio_base_wallet_admission_worker',ca);
 const output=await open(report,'wx',0o600);
 try{
  connection.verify();
  const {receipt}=await bindHostedBaseWalletAdmission(reference,scope,connection.connect);
  await output.writeFile(JSON.stringify({...receipt,scopeSha256:scopeSha,referenceSha256:referenceSha},null,2)+'\n');
  console.log('Recorded the exact retained wallet binding. No operation was submitted.');
 }finally{await Promise.all([connection.close(),output.close()]);}
}catch{
 console.error('Wallet admission receipt unavailable. If a commit was attempted, reconcile by retrying the same pinned proof version to a new report path.');
 process.exitCode=1;
}
