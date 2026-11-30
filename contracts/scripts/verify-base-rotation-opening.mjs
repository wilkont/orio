import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Interface} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {readPinnedRotationHandoff} from '../sdk/base-rotation-deployment.mjs';
import {verifyBaseRuntimeAndReserve} from '../../services/control-foundation/src/base-reserve-custody.ts';
import {HttpsBaseReserveCustodyReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';

const sha=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x);
const natural=x=>typeof x==='string'&&/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(x);
const zero='0x'+'0'.repeat(64);
const abi=new Interface(['function launchApprovalDigest() view returns(bytes32)','function masterGeneration() view returns(uint256)',
 'function launchAuthority() view returns(address)','function originalClaims() view returns(address)',
 'function replacementMaster() view returns(address)','function replacementOracle() view returns(address)',
 'function replacementRoute() view returns(address)','function activeEpoch() view returns(uint256,uint48,uint256,uint256)',
 'function used() view returns(bool)','function deadline() view returns(uint48)','function read() view returns(uint256,bool)',
 'function companyFees(address) view returns(uint256)','function balanceOf(address) view returns(uint256)']);

function pinned(bytes,pin,label){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>128_000||!digest(pin)||sha(bytes)!==pin)
  throw Error('Incorrect independent '+label+' pin');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

/** Assemble exact opening evidence. This deliberately does not call the launch approval gate. */
export async function verifyBaseRotationOpening(input){
 const {handoff,handoffSha256,draftBytes,draftSha256,inactiveBytes,inactiveSha256,feeBytes,feeSha256,first,second}=input;
 const h=readPinnedRotationHandoff(handoff,handoffSha256);
 const draft=pinned(draftBytes,draftSha256,'unsigned draft'),inactive=pinned(inactiveBytes,inactiveSha256,'inactive deployment'),
  fees=pinned(feeBytes,feeSha256,'finalized fees');
 if(draft.status!=='UNSIGNED_SPEND_APPROVED_INACTIVE_BASE_ROTATION_CREATION'||draft.signed!==false||draft.submitted!==false||
    inactive.status!=='BASE_ROTATION_DEPLOYMENT_OBSERVED_INACTIVE'||fees.status!=='FINALIZED_BASE_ROTATION_FEES_WITHIN_PERMIT'||
    fees.ledgerPosted!==false||[draft,inactive,fees].some(x=>x.chainId!==h.chainId||x.controller!==h.controller||
     x.handoffSha256!==handoffSha256||x.financialExecutionEnabled!==false)||
    [draft,fees].some(x=>x.releaseDigest!==h.releaseDigest||x.sender!==h.deployer)||draft.nonce!==h.nonce||
    fees.draftSha256!==draftSha256||fees.authorizationId!==draft.authorizationId||fees.authorizationDigest!==draft.authorizationDigest||
    fees.signingDigest!==draft.signingDigest||!digest(fees.authorizationDigest)||
    chainHash(inactive.transactionHash)!==chainHash(fees.transactionHash)||
    chainHash(inactive.deploymentBlockHash)!==chainHash(fees.blockHash)||inactive.deploymentBlockNumber!==fees.blockNumber||
    ![inactive.origin,inactive.observedBlockNumber,fees.blockNumber].every(natural)||
    (BigInt(inactive.origin)*1000n).toString()!==fees.includedAtMs||
    !digest(inactive.controllerRuntime?.originIndependentRuntimeSha256)||
    inactive.controllerRuntime.originIndependentRuntimeSha256!==draft.simulation?.originIndependentRuntimeSha256||
    inactive.newClaims?.address!==h.newClaims.address||inactive.newClaims?.runtimeSha256!==h.newClaims.runtimeSha256)
  throw Error('Rotation fee, simulation and deployment records do not describe the same creation');
 const runtimeManifest=Buffer.from(JSON.stringify(inactive.manifest));
 if(sha(runtimeManifest)!==inactive.contractSetDigest)throw Error('Rotation inactive manifest differs from its digest');
 const now=input.nowSeconds??Math.floor(Date.now()/1000);
 const {runtime,reserve}=await verifyBaseRuntimeAndReserve({runtimeProfile:'rotation-opening',contractSetDigest:inactive.contractSetDigest,
  runtimeManifest,first,second,nowSeconds:now});
 if(reserve.controller!==h.controller||reserve.claims!==h.originalClaims.address||reserve.vault!==h.children.reserveVault||
    reserve.currency!==h.children.currency||reserve.findings.length||reserve.referencePriceUsd36!==String(10n**36n)||
    [reserve.version,reserve.supplyAtoms,reserve.roundingUsd54,...Object.values(reserve.units)].some(n=>n!=='0')||
    BigInt(runtime.blockNumber)<BigInt(inactive.observedBlockNumber)||
    runtime.blockNumber===inactive.observedBlockNumber&&runtime.blockHash!==chainHash(inactive.observedBlockHash))
  throw Error('Rotation opening reserve is not the verified empty generation-zero deployment');
 const role=new Map(runtime.contracts.map(x=>[x.role,x]));
 const r=h.replacement,expectedRoles={'launch-authority':h.launchAuthority,'original-oracle':h.children.originalOracle,
  'replacement-master':r.asset,'replacement-oracle':h.children.replacementOracle,'replacement-route':h.children.replacementRoute};
 if(Object.entries(expectedRoles).some(([name,address])=>role.get(name)?.address!==address)||
    role.get('rotation-controller')?.runtimeSha256!==inactive.controllerRuntime.runtimeSha256||
    role.get('original-claims')?.runtimeSha256!==h.originalClaims.runtimeSha256||
    runtime.contracts.some(x=>x.address===h.newClaims.address))throw Error('Rotation release manifest disagrees with the handoff');
 const pin={blockHash:runtime.blockHash,requireCanonical:true},c=h.controller,v=reserve.vault,route=h.children.replacementRoute;
 const read=async reader=>{
  const call=async(to,name,args=[])=>{
   const raw=await reader.request('eth_call',[{to,data:abi.encodeFunctionData(name,args)},pin]);
   const reply=abi.decodeFunctionResult(name,raw);
   if(abi.encodeFunctionResult(name,reply)!==raw)throw Error('Noncanonical rotation opening readback');
   return reply;
  };
  const required=[[c,'launchApprovalDigest',zero],[c,'masterGeneration',0n],[c,'launchAuthority',h.launchAuthority],
   [c,'originalClaims',reserve.claims],[c,'replacementMaster',r.asset],[c,'replacementOracle',h.children.replacementOracle],
   [c,'replacementRoute',route],[route,'used',false],[route,'deadline',BigInt(r.deadline)],
   [v,'companyFees',0n,[r.asset]],[r.asset,'balanceOf',0n,[v]],[r.asset,'balanceOf',0n,[reserve.claims]]];
  for(const [target,name,expected,args] of required){
   const [actual]=await call(target,name,args);
   if((typeof actual==='string'?actual.toLowerCase():actual)!==expected)throw Error('Rotation opening state changed: '+name);
  }
  if((await call(c,'activeEpoch')).some(n=>n!==0n)||await reader.request('eth_getCode',[h.newClaims.address,pin])!=='0x')
   throw Error('Rotation opening has an active epoch or unexpected replacement claim book');
  const [replacementUsd36,allowsIssuance]=await call(h.children.replacementOracle,'read');
  if(!allowsIssuance||replacementUsd36<995n*10n**33n||replacementUsd36>1005n*10n**33n||BigInt(r.deadline)<=BigInt(now))
   throw Error('Rotation opening replacement price or route expiry does not qualify');
  const anchor=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(runtime.blockNumber).toString(16),false]));
  if(chainHash(anchor.hash)!==runtime.blockHash||chainQuantity(anchor.number)!==BigInt(runtime.blockNumber)||
     chainQuantity(anchor.timestamp)!==BigInt(runtime.blockTimestamp))throw Error('Rotation opening anchor changed');
  return String(replacementUsd36);
 };
 const checks=await Promise.allSettled([read(first),read(second)]);
 for(const x of checks)if(x.status==='rejected')throw x.reason;
 const [a,b]=checks.map(x=>x.value);
 if(a!==b)throw Error('Rotation opening price sources disagree');
 if(input.nowSeconds===undefined){
  const end=BigInt(Math.floor(Date.now()/1000));
  if(end>=BigInt(r.deadline)||end-BigInt(runtime.blockTimestamp)>3600n)throw Error('Rotation opening evidence expired during observation');
 }
 return {status:'BASE_ROTATION_OPENING_EVIDENCE_ONLY',chainId:h.chainId,releaseDigest:h.releaseDigest,
  contractSetDigest:runtime.contractSetDigest,handoffSha256,draftSha256,inactiveSha256,feeSha256,
  deploymentTransactionHash:fees.transactionHash,controller:h.controller,checkpoint:reserve.checkpoint,
  reserve,replacement:{asset:r.asset,usd36:a,route,deadline:r.deadline,futureClaims:h.newClaims},
  providers:runtime.sources,legalCustodyVerified:false,treasuryFunded:false,controlLedgerReconciled:false,
  launchApprovalsVerified:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [file,handoffSha256,draftFile,draftSha256,inactiveFile,inactiveSha256,feeFile,feeSha256,output]=process.argv.slice(2);
  if(process.argv.length!==11||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [handoff,draftBytes,inactiveBytes,feeBytes]=await Promise.all([file,draftFile,inactiveFile,feeFile].map(f=>boundedFile(f,128_000)));
  const reader=slot=>new HttpsBaseReserveCustodyReader(baseDeploymentProviderConfig(slot));
  const result=await verifyBaseRotationOpening({handoff,handoffSha256,draftBytes,draftSha256,inactiveBytes,inactiveSha256,
   feeBytes,feeSha256,first:reader('FIRST'),second:reader('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote inactive rotation opening evidence; nothing submitted or activated.');
 }catch{
  console.error('No rotation opening evidence written: verify exact archives, runtime and current finalized opening custody.');
  process.exitCode=1;
 }
}
