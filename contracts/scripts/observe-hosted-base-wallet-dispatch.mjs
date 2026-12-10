import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { boundedFile } from './prepare-base-wallet-factory.mjs';
import { baseDeploymentProviderConfig } from './verify-base-deployment-preflight.mjs';
import { observeHostedBaseWalletDispatch } from '../sdk/base-wallet-dispatch-recovery.mjs';

const [proofPath,proofSha,bindingPath,bindingSha,fromBlock,throughBlock,report,...rest]=process.argv.slice(2);
const digest=/^[a-f0-9]{64}(?![\s\S])/;
if(rest.length||!proofPath||!bindingPath||!digest.test(proofSha??'')||!digest.test(bindingSha??'')||
   !fromBlock||!throughBlock||!report?.endsWith('.json')){
 console.error('Usage: node scripts/observe-hosted-base-wallet-dispatch.mjs proof.json proof-sha256 binding.json binding-sha256 from-block through-block new-report.json');
 process.exitCode=2;
}else try{
 const [proofBytes,bindingBytes]=await Promise.all([boundedFile(proofPath,16_384),boundedFile(bindingPath,16_384)]);
 if(createHash('sha256').update(bindingBytes).digest('hex')!==bindingSha)throw Error('Untrusted binding receipt');
 const binding=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bindingBytes));
 const result=await observeHostedBaseWalletDispatch({proofBytes,expectedProofSha256:proofSha,binding,fromBlock,throughBlock,
  first:baseDeploymentProviderConfig('FIRST'),second:baseDeploymentProviderConfig('SECOND')});
 await writeFile(report,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(result.status);
}catch{
 console.error('Wallet dispatch evidence unavailable. Verify the pinned proof, binding receipt, providers and finalized range.');
 process.exitCode=1;
}
