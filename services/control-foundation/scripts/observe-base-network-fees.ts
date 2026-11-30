import { writeFile } from 'node:fs/promises';
import { observeBaseFeeOracle } from '../src/base-network-fees.ts';
import { HttpsBaseFeeReader,parseRpcHeaders } from '../src/chain-rpc.ts';

const [size,gasLimit,out]=process.argv.slice(2);
if(process.argv.length!==5||!size||!gasLimit||!out?.endsWith('.json')){
 console.error('Usage: node scripts/observe-base-network-fees.ts unsigned-bundle-bytes outer-gas-limit new-observation.json');
 process.exitCode=2;
}else{
 try{
  const reader=(slot:'FIRST'|'SECOND')=>{
   const endpoint=process.env[`ORIO_RUNTIME_RPC_${slot}`];
   if(!endpoint)throw Error('Missing fee provider');
   const sourceId=new URL(endpoint).hostname,headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${slot}_HEADERS`]);
   return new HttpsBaseFeeReader(headers?{sourceId,endpoint,headers}:{sourceId,endpoint});
  };
  const result=await observeBaseFeeOracle(reader('FIRST'),reader('SECOND'),size,gasLimit);
  await writeFile(out,JSON.stringify({...result,observedAt:new Date().toISOString()},null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Observed matching Base oracle fee estimates. No quote authorized or operation submitted.');
 }catch{
  console.error('No Base fee observation created: check scope, provider agreement and pricing freshness.');
  process.exitCode=1;
 }
}
