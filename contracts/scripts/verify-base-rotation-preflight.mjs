import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Interface} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {readPinnedRotationHandoff,verifyRotationExternalRuntime} from '../sdk/base-rotation-deployment.mjs';
import {verifyBaseRotationControllerRuntime} from '../sdk/base-rotation-runtime.mjs';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {baseNativeUsdc,circleImplementationSlot,HttpsBaseReserveCustodyReader,HttpsBaseRotationCreationReader,HttpsBaseTreasuryReader}
 from '../../services/control-foundation/src/chain-rpc.ts';

const abi=new Interface(['function decimals() view returns(uint8)','function paused() view returns(bool)',
 'function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)']);
const addresses=h=>[h.controller,...Object.values(h.children)];
const usdLower=995n*10n**33n,usdUpper=1005n*10n**33n;

export function rotationPreflightReader(handoff,handoffSha256,gasLimit,config,fetchImplementation){
 const h=readPinnedRotationHandoff(handoff,handoffSha256),sender=h.deployer;
 const nonces=new Map([sender,...addresses(h)].map(address=>[address,new HttpsBaseTreasuryReader(config,{sender:address},fetchImplementation)]));
 const custody=new HttpsBaseReserveCustodyReader(config,fetchImplementation);
 const creation=new HttpsBaseRotationCreationReader(config,{sender,initCode:h.initCode,gasLimit},fetchImplementation);
 return {sourceId:custody.sourceId,simulateCreation(blockHash,limit){
  if(limit!==gasLimit)throw Error('Rotation creation gas ceiling differs from the scoped simulation');
  return creation.simulate(blockHash);
 },request(method,params){
  if(method==='eth_getTransactionCount'){
   const scoped=nonces.get(params[0]);
   if(!scoped||params[1]==='pending'&&params[0]!==sender)throw Error('Nonce request outside rotation preflight scope');
   return scoped.request(method,params);
  }
  return custody.request(method,params);
 }};
}

/** Read-only observation; the pending nonce is not a reservation. */
export async function verifyBaseRotationPreflight({handoff,handoffSha256,externalManifest,gasLimit,first,second,nowSeconds}){
 const h=readPinnedRotationHandoff(handoff,handoffSha256),sender=h.deployer,expectedNonce=BigInt(h.nonce);
 if(typeof gasLimit!=='string'||!/^[1-9][0-9]{0,7}(?![\s\S])/.test(gasLimit)||BigInt(gasLimit)>16_777_216n)
  throw Error('Invalid rotation creation gas ceiling');
 const now=nowSeconds??Math.floor(Date.now()/1000);
 const {external,rolesByName}=await verifyRotationExternalRuntime(h,externalManifest,first,second,now);
 const pointer=rolesByName.get('master-implementation')?.address;
 if(!pointer||[sender,h.replacement.maker,h.companyRecipient].includes(pointer))throw Error('Pinned native USDC implementation is required');
 const deadline=BigInt(h.replacement.deadline),timestamp=BigInt(external.blockTimestamp);
 if(deadline<=BigInt(now))throw Error('Rotation route expired before deployment');
 const pin={blockHash:external.blockHash,requireCanonical:true};
 const read=async reader=>{
  const call=async (to,name)=>{
   const data=abi.encodeFunctionData(name),raw=await reader.request('eth_call',[{to,data},pin]);
   const decoded=abi.decodeFunctionResult(name,raw);
   if(abi.encodeFunctionResult(name,decoded)!==raw)throw Error('Noncanonical rotation preflight observation');
   return decoded;
  };
  const nonceAt=async (address,at)=>chainQuantity(await reader.request('eth_getTransactionCount',[address,at]));
  const codeAt=address=>reader.request('eth_getCode',[address,pin]);
  const [finalized,pending,code,usdcPointer,nativeDecimals,issuerPause,secondaryDecimals]=await Promise.all([
   nonceAt(sender,pin),nonceAt(sender,'pending'),codeAt(sender),reader.request('eth_getStorageAt',[baseNativeUsdc,circleImplementationSlot,pin]),
   call(baseNativeUsdc,'decimals'),call(baseNativeUsdc,'paused'),call(h.replacement.asset,'decimals'),
  ]);
  if(finalized!==expectedNonce||pending!==expectedNonce||code!=='0x')throw Error('Rotation deployer nonce changed or has delegated code');
  if(usdcPointer!=='0x'+pointer.slice(2).padStart(64,'0')||nativeDecimals[0]!==6n||issuerPause[0]!==false)
   throw Error('Native USDC implementation, precision or issuer pause drifted');
  if(secondaryDecimals[0]>18n)throw Error('Unsupported replacement asset precision');
  for(const address of addresses(h)){
   const [code,nonce]=await Promise.all([codeAt(address),nonceAt(address,pin)]);
   if(code!=='0x'||nonce!==0n)throw Error('A predicted rotation creation address is occupied');
  }
  const feed=async address=>{
   const [[precision],[round,answer,,updated,answered]]=await Promise.all([call(address,'decimals'),call(address,'latestRoundData')]);
   if(precision>18n||round===0n||answer<=0n||answered<round||updated===0n||updated>timestamp||timestamp-updated>300n)
    throw Error('Unavailable or stale rotation price source');
   return {address,round:String(round),answered:String(answered),precision:String(precision),updated:String(updated),
    usd36:String(answer*10n**(36n-precision))};
  };
  const pair=async sources=>{
   const rounds=await Promise.all(sources.map(feed)),[a,b]=rounds.map(r=>BigInt(r.usd36));
   const [low,high]=a<=b?[a,b]:[b,a];
   if(high-low>low*20_000n/1_000_000n||low<usdLower||low>usdUpper)
    throw Error('Rotation sources disagree or the conservative valuation is outside the issuance band');
   return {rounds,lowerUsd36:String(low)};
  };
  const [original,replacement]=await Promise.all([pair(h.initialSources),pair(h.replacement.sources)]);
  const simulated=await reader.simulateCreation(external.blockHash,gasLimit);
  const creation=verifyBaseRotationControllerRuntime(h,simulated,timestamp,secondaryDecimals[0]);
  if(await nonceAt(sender,'pending')!==expectedNonce)throw Error('Pending rotation nonce changed during preflight');
  const canonical=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(external.blockNumber).toString(16),false]));
  if(chainHash(canonical.hash)!==external.blockHash||chainQuantity(canonical.number)!==BigInt(external.blockNumber)||
    chainQuantity(canonical.timestamp)!==timestamp)throw Error('Rotation preflight anchor changed');
  return {original,replacement,replacementDecimals:String(secondaryDecimals[0]),creation:{...creation,gasLimit,valueWei:'0'}};
 };
 const reads=await Promise.allSettled([read(first),read(second)]);
 for(const result of reads)if(result.status==='rejected')throw result.reason;
 const [a,b]=reads.map(r=>r.value);
 if(JSON.stringify(a)!==JSON.stringify(b))throw Error('Base rotation preflight sources disagree');
 if(nowSeconds===undefined){
  const end=BigInt(Math.floor(Date.now()/1000));
  if(end>=deadline||end-timestamp>3600n)throw Error('Rotation preflight expired during observation');
 }
 return {status:'READ_ONLY_BASE_ROTATION_PREFLIGHT_MATCHED',chainId:h.chainId,handoffSha256,releaseDigest:h.releaseDigest,
  externalContractSetDigest:h.externalContractSetDigest,deployer:sender,nonce:h.nonce,nativeUsdcImplementation:pointer,
  ...(rolesByName.has('base-fee-oracle')?{feeOracle:rolesByName.get('base-fee-oracle')}:{}),
  predictedVacantAddresses:[h.controller,...Object.values(h.children)],observations:a,
  checkpoint:{blockHash:external.blockHash,blockNumber:external.blockNumber,blockTimestamp:external.blockTimestamp},
  sources:external.sources,authorizationVerified:false,productionProvidersQualified:false,signed:false,submitted:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [input,handoffSha256,manifest,gasLimit,output]=process.argv.slice(2);
  if(process.argv.length!==7||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [handoff,externalManifest]=await Promise.all([boundedFile(input,128_000),boundedFile(manifest,65_536)]);
  const reader=slot=>rotationPreflightReader(handoff,handoffSha256,gasLimit,baseDeploymentProviderConfig(slot));
  const result=await verifyBaseRotationPreflight({handoff,handoffSha256,externalManifest,gasLimit,first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote one read-only Base rotation preflight; no authorization or transaction created.');
 }catch{
  console.error('No rotation preflight written: verify handoff, dependencies, price rounds, route expiry, nonce and creation simulation.');
  process.exitCode=1;
 }
}
