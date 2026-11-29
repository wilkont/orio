import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {HttpsBaseTreasuryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {baseRotationDeploymentReadScope,observeInactiveBaseRotationDeployment} from '../sdk/base-rotation-deployment.mjs';

/** Reuse the read-only, pinned transaction transport without its nonce capability. */
export function baseRotationDeploymentReader(config,scope,fetchImplementation){
 const transport=new HttpsBaseTreasuryReader(config,scope,fetchImplementation);
 const methods=new Set(['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call','eth_getTransactionByHash','eth_getTransactionReceipt']);
 return {sourceId:transport.sourceId,request(method,params){
  if(!methods.has(method))throw Error('Unsupported read-only rotation deployment request');
  return transport.request(method,params);
 }};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [input,handoffSha256,manifest,transactionHash,output]=process.argv.slice(2);
  if(process.argv.length!==7||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [handoff,externalManifest]=await Promise.all([boundedFile(input,128_000),boundedFile(manifest,65_536)]);
  const scope=baseRotationDeploymentReadScope(handoff,handoffSha256,transactionHash);
  const reader=slot=>baseRotationDeploymentReader(baseDeploymentProviderConfig(slot),scope);
  const result=await observeInactiveBaseRotationDeployment({handoff,handoffSha256,externalManifest,transactionHash,
   first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote exact inactive Base rotation deployment evidence; nothing was submitted or activated.');
 }catch{
  console.error('No rotation deployment evidence written: verify handoff, providers, exact finalized creation and inactive state.');
  process.exitCode=1;
 }
}
