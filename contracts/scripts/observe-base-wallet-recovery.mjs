import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {HttpsReserveReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {observeBaseWalletRecovery} from '../sdk/base-wallet-recovery-status.mjs';

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [enrollment,expectedEnrollmentDigest,manifest,output]=process.argv.slice(2);
  if(process.argv.length!==6||!output?.endsWith('.json'))throw Error('Required private inputs are missing');
  const [enrollmentBytes,runtimeManifest]=await Promise.all([boundedFile(enrollment,8192),boundedFile(manifest,65_536)]);
  const reader=slot=>new HttpsReserveReader(baseDeploymentProviderConfig(slot));
  const report=await observeBaseWalletRecovery({enrollmentBytes,expectedEnrollmentDigest,runtimeManifest,
   first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote private wallet recovery status; nothing signed or submitted.');
 }catch{
  console.error('No wallet recovery report written. Check the pinned enrollment, runtime and providers.');
  process.exitCode=1;
 }
}
