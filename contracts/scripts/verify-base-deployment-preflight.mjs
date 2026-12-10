import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {getCreateAddress,id,keccak256} from 'ethers';
import {boundedFile,readBaseDeploymentScope} from './prepare-base-wallet-factory.mjs';
import {chainAddress,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {baseNativeUsdc,circleImplementationSlot,HttpsBaseReserveCustodyReader,HttpsBaseTreasuryReader,
 parseRpcHeaders} from '../../services/control-foundation/src/chain-rpc.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';

const zero='0x'+'0'.repeat(64);
const addressWord=address=>'0x'+address.slice(2).padStart(64,'0');
const requireAddress=value=>{
 const normalized=chainAddress(value);
 if(normalized!==value||normalized==='0x'+'0'.repeat(40))throw Error('Invalid exact external dependency address');
 return normalized;
};
function readScope(input){
 const scope=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 const {p,sender,nonce,expected,firstSourceRole}=scope;
 const externals=chainObject(p.externalDependencies);
 if(p.master!==baseNativeUsdc||Object.keys(externals).length!==3)
  throw Error('Original handoff did not pin the Base external dependencies');
 const dependencies=new Map([['entry-point',p.entryPoint],['master',baseNativeUsdc],
  ...['sequencer',firstSourceRole,'streams-verifier'].map(role=>[role,requireAddress(externals[role])])]);
 const future=new Map([...expected].filter(([role])=>role!=='entry-point'));
 future.set('wallet-factory',getCreateAddress({from:sender,nonce}).toLowerCase());
 const all=[sender,...future.values(),...dependencies.values()];
 if(new Set(all).size!==all.length)throw Error('Deployment and external dependency addresses overlap');
 return {...scope,dependencies,future};
}

/** Compare the reviewed opening state against two read-only Base providers. */
export async function verifyBaseDeploymentPreflight(input){
 const {p,sender,chronicle,firstSourceRole,startingNonce,dependencies,future}=readScope(input);
 const now=input.nowSeconds??Math.floor(Date.now()/1000);
 const {first,second}=input;
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:input.externalContractSetDigest},
  input.externalRuntimeManifest,first,second,now);
 const contracts=new Map(runtime.contracts.map(c=>[c.role,c]));
 if(contracts.size!==dependencies.size+1||
  [...dependencies].some(([role,address])=>contracts.get(role)?.address!==address)||
  !contracts.has('master-implementation'))throw Error('External runtime manifest is incomplete or differs from the handoff');
 const implementation=contracts.get('master-implementation').address;
 if(implementation===sender||[...future.values()].includes(implementation))
  throw Error('Native USDC implementation overlaps a planned deployment');
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 await Promise.all([first,second].map(async reader=>{
  const [finalized,pending,code,entryCode,usdcPointer,decimals,paused]=await Promise.all([
   reader.request('eth_getTransactionCount',[sender,pin]),reader.request('eth_getTransactionCount',[sender,'pending']),
   reader.request('eth_getCode',[sender,pin]),reader.request('eth_getCode',[p.entryPoint,pin]),
   reader.request('eth_getStorageAt',[baseNativeUsdc,circleImplementationSlot,pin]),
   reader.request('eth_call',[{to:baseNativeUsdc,data:'0x313ce567'},pin]),
   reader.request('eth_call',[{to:baseNativeUsdc,data:'0x5c975abb'},pin]),
  ]);
  if(chainQuantity(finalized)!==startingNonce||chainQuantity(pending)!==startingNonce||code!=='0x')
   throw Error('The finalized or pending sender nonce differs, or the sender has delegated code');
  if(typeof entryCode!=='string'||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(entryCode)||
   createHash('sha256').update(Buffer.from(entryCode.slice(2),'hex')).digest('hex')!==contracts.get('entry-point').runtimeSha256||
   keccak256(entryCode)!==p.entryPointCodeHash)throw Error('EntryPoint runtime differs from original handoff');
  if(usdcPointer!==addressWord(implementation)||decimals!=='0x'+'6'.padStart(64,'0')||paused!==zero)
   throw Error('Native USDC implementation, precision or issuer pause differs from expected opening state');
  if(chronicle){
   const to=dependencies.get(firstSourceRole),params=chainObject(p.oracleParameters);
   const [sourceCode,feedId,precision]=await Promise.all([
    reader.request('eth_getCode',[to,pin]),reader.request('eth_call',[{to,data:id('wat()').slice(0,10)},pin]),
    reader.request('eth_call',[{to,data:'0x313ce567'},pin]),
   ]);
   if(typeof sourceCode!=='string'||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(sourceCode)||
    keccak256(sourceCode)!==params.chronicleSourceCodeHash||
    typeof feedId!=='string'||feedId===zero||!/^0x[0-9a-f]{64}(?![\s\S])/.test(feedId)||feedId!==params.chronicleFeedId||
    typeof params.chroniclePrecision!=='string'||!/^(0|[1-9]|1[0-8])(?![\s\S])/.test(params.chroniclePrecision)||
    precision!=='0x'+BigInt(params.chroniclePrecision).toString(16).padStart(64,'0'))
    throw Error('Chronicle source identity, code or precision differs from the exact handoff');
  }
  // A zero code response is insufficient: a code-less account with nonzero nonce can also block CREATE.
  for(const address of future.values()){
   const [targetCode,targetNonce]=await Promise.all([reader.request('eth_getCode',[address,pin]),
    reader.request('eth_getTransactionCount',[address,pin])]);
   if(targetCode!=='0x'||chainQuantity(targetNonce)!==0n)throw Error('A predicted creation address is occupied at the finalized checkpoint');
  }
  if(chainQuantity(await reader.request('eth_getTransactionCount',[sender,'pending']))!==startingNonce)
   throw Error('Pending sender nonce changed during deployment preflight');
 }));
 if(input.nowSeconds===undefined&&BigInt(Math.floor(Date.now()/1000))-BigInt(runtime.blockTimestamp)>3600n)
  throw Error('Deployment evidence expired before completion');
 return {status:'READ_ONLY_BASE_DEPLOYMENT_PREFLIGHT_MATCHED',chainId:'8453',originalPlanSha256:input.expectedPlanDigest,
  releaseDigest:p.releaseDigest,externalContractSetDigest:input.externalContractSetDigest,sender,startingNonce:String(startingNonce),
  externalDependencies:{...Object.fromEntries(dependencies),'master-implementation':implementation},
  checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash,timestamp:runtime.blockTimestamp},
  predictedVacantAddresses:Object.fromEntries(future),authorizationVerified:false,feeEnvelopeVerified:false,
  productionProvidersQualified:false,submitted:false,financialExecutionEnabled:false};
}

export function baseDeploymentProviderConfig(slot){
 const endpoint=process.env['ORIO_RUNTIME_RPC_'+slot],sourceId=new URL(endpoint).hostname;
 const headers=parseRpcHeaders(process.env['ORIO_RUNTIME_RPC_'+slot+'_HEADERS']);
 return {sourceId,endpoint,...(headers?{headers}:{})};
}

export function baseDeploymentReadOnlySource(input,config){
   const {sender,future}=readScope(input);
   const {sourceId}=config;
   const nonceReaders=new Map([sender,...future.values()].map(address=>[address,new HttpsBaseTreasuryReader(config,{sender:address})]));
   const custody=new HttpsBaseReserveCustodyReader(config);
   return {sourceId,request(method,params){
    if(method==='eth_getTransactionCount'){
     const target=nonceReaders.get(params[0]);
     if(!target||params[1]==='pending'&&params[0]!==sender)throw Error('Nonce request outside the deployment scope');
     return target.request(method,params);
    }
    return custody.request(method,params);
   }};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,manifest,externalContractSetDigest,output]=process.argv.slice(2);
  if(process.argv.length!==7||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [planBytes,externalRuntimeManifest]=await Promise.all([boundedFile(plan,1_048_576),boundedFile(manifest,65_536)]);
  const input={planBytes,expectedPlanDigest,externalRuntimeManifest,externalContractSetDigest};
  const source=slot=>baseDeploymentReadOnlySource(input,baseDeploymentProviderConfig(slot));
  const result=await verifyBaseDeploymentPreflight({...input,first:source('FIRST'),second:source('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote one read-only Base deployment preflight; no authorization or transaction created.');
 }catch{
  console.error('No deployment preflight written: verify input digests, providers, finalized external runtime and nonce scope.');
  process.exitCode=1;
 }
}
