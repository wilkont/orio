import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedFile } from './prepare-base-wallet-factory.mjs';
import { readHostedBaseWalletDispatchAttempt } from '../sdk/base-wallet-dispatch-recovery.mjs';
import { inspectHostedBaseWalletDispatchSession } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { privateBaseLedgerConnection } from '../../services/control-foundation/src/base-ledger-private-connection.ts';

const [bundle,scopeSha,report,proofSha,bindingSha,...rest]=process.argv.slice(2);
const lookup=proofSha!==undefined||bindingSha!==undefined;
const digest=/^[a-f0-9]{64}(?![\s\S])/;
if(rest.length||!bundle||!digest.test(scopeSha??'')||!report?.endsWith('.json')||
   lookup&&(!digest.test(proofSha??'')||!digest.test(bindingSha??''))){
 console.error('Usage: node scripts/inspect-hosted-base-wallet-dispatch.mjs private-bundle scope-sha256 new-report.json [proof-sha256 binding-sha256]');
 process.exitCode=2;
}else try{
 const bytes=await boundedFile(join(bundle,'wallet-admission-scope.json'),16_384);
 if(createHash('sha256').update(bytes).digest('hex')!==scopeSha)throw Error('Untrusted wallet dispatch scope');
 const scope=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
 if(scope?.account!=='720232346199'||scope.region!=='us-east-1'||scope.databaseResourceId!=='db-55IAG52KASAQVBJG27S3NAKUZM'||
    !digest.test(scope.contractSetDigest??''))throw Error('Unexpected wallet dispatch runtime scope');
 const ca=await boundedFile(join(bundle,'rds-ca.pem'),1_048_576);
 const connection=privateBaseLedgerConnection(scope,'orio_base_wallet_dispatch_worker',ca);
 try{
  let result,proofHashes={};
  if(lookup){
   const [proofBytes,bindingBytes]=await Promise.all([boundedFile(join(bundle,'wallet-proof.json'),16_384),
    boundedFile(join(bundle,'wallet-binding.json'),16_384)]);
   if(createHash('sha256').update(bindingBytes).digest('hex')!==bindingSha)throw Error('Untrusted wallet binding receipt');
   const binding=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bindingBytes));
   result=await readHostedBaseWalletDispatchAttempt({proofBytes,expectedProofSha256:proofSha,binding,
    expectedContractSetDigest:scope.contractSetDigest},connection.connect);
   proofHashes={proofSha256:proofSha,bindingSha256:bindingSha};
  }else result=await inspectHostedBaseWalletDispatchSession(connection.connect);
  const output=await open(report,'wx',0o600);
  try{await output.writeFile(JSON.stringify({...result,scopeSha256:scopeSha,...proofHashes},null,2)+'\n');}
  finally{await output.close();}
  console.log(result.status);
 }finally{await connection.close();}
}catch{
 console.error('Private wallet dispatch access could not be verified.');
 process.exitCode=1;
}
