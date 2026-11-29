import {createHash,createPublicKey,verify} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Transaction} from 'ethers';
import {boundedFile,readBaseDeploymentScope} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig,baseDeploymentReadOnlySource,verifyBaseDeploymentPreflight} from './verify-base-deployment-preflight.mjs';
import {chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {HttpsBaseDeploymentBalanceReader,HttpsBaseFeeReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {observeBaseFeeOracle} from '../../services/control-foundation/src/base-network-fees.ts';

const sha=x=>createHash('sha256').update(x).digest('hex');
const decode=x=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(x));
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x)&&x!=='0'.repeat(64);
const exact=(x,fields)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&
 fields.every(field=>Object.hasOwn(x,field));
const uint=(x,bits=256)=>typeof x==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(x)&&BigInt(x)<1n<<BigInt(bits);
const fields=['schemaVersion','purpose','chainId','originalPlanSha256','externalContractSetDigest','releaseDigest','trustDigest',
 'rehearsalDigest','authorizationId','signerId','issuedAtMs','expiresAtMs','maximumTotalFeeWei','fees'];
const feeFields=['role','gasLimit','maxFeePerGasWei','maxPriorityFeePerGasWei','maximumL1FeeWei','maximumOperatorFeeWei'];
export const baseDeploymentPermitBytes=p=>Buffer.from(JSON.stringify(['ORIO-BASE-INACTIVE-DEPLOYMENT/v1',
 ...fields.slice(0,-1).map(k=>p[k]),p.fees.map(item=>feeFields.map(k=>item[k]))]));

export function verifyBaseDeploymentPermit(input,scope,evaluationTimeMs){
 const {permit,trustBytes,expectedTrustDigest,rehearsalBytes}=input;
 const now=evaluationTimeMs;
 const fail=()=>Error('Invalid exact inactive deployment spend authorization');
 if(!exact(permit,['payload','signature']))throw fail();
 const {payload:p,signature}=permit;
 if(!exact(p,fields)||p.schemaVersion!==1||p.chainId!=='8453'||p.purpose!=='BASE_INACTIVE_CONTRACT_CREATIONS'||
  p.originalPlanSha256!==input.expectedPlanDigest||p.externalContractSetDigest!==input.externalContractSetDigest||
  p.releaseDigest!==scope.p.releaseDigest||!digest(p.authorizationId)||!digest(p.rehearsalDigest)||!digest(p.trustDigest)||
  typeof p.signerId!=='string'||!/^[A-Za-z0-9:_-]{1,100}(?![\s\S])/.test(p.signerId)||
  !Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(p.issuedAtMs)||p.issuedAtMs<0||
  !Number.isSafeInteger(p.expiresAtMs)||p.expiresAtMs-p.issuedAtMs>86_400_000||now<p.issuedAtMs||now>=p.expiresAtMs||
  !uint(p.maximumTotalFeeWei)||p.maximumTotalFeeWei==='0'||
  !Array.isArray(p.fees)||p.fees.length!==scope.steps.length||
  typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==(?![\s\S])/.test(signature))throw fail();
 const total=p.fees.reduce((sum,fee,i)=>{
  if(!exact(fee,feeFields)||fee.role!==scope.steps[i].role||
   !feeFields.slice(1).every(k=>uint(fee[k]))||BigInt(fee.gasLimit)<21_000n||BigInt(fee.gasLimit)>100_000_000n||
   fee.maxFeePerGasWei==='0'||fee.maximumL1FeeWei==='0'||BigInt(fee.maxPriorityFeePerGasWei)>BigInt(fee.maxFeePerGasWei))throw fail();
  return sum+BigInt(fee.gasLimit)*BigInt(fee.maxFeePerGasWei)+BigInt(fee.maximumL1FeeWei)+BigInt(fee.maximumOperatorFeeWei);
 },0n);
 if(total>BigInt(p.maximumTotalFeeWei))throw Error('Ordered per-transaction fee ceilings exceed the authorized aggregate');
 if(!Buffer.isBuffer(trustBytes)||!trustBytes.length||trustBytes.length>1_048_576||
  p.trustDigest!==expectedTrustDigest||sha(trustBytes)!==expectedTrustDigest)throw Error('Untrusted deployment signer registry');
 const registry=decode(trustBytes);
 if(!Array.isArray(registry)||registry.length===0||registry.length>100||registry.some(r=>!r||typeof r.id!=='string')||
  new Set(registry.map(r=>r.id)).size!==registry.length)throw Error('Invalid deployment signer registry');
 const signer=registry.find(r=>r.id===p.signerId);
 if(!signer||signer.revoked!==false||!Array.isArray(signer.roles)||!signer.roles.includes('financial')||
  typeof signer.publicKeyPem!=='string'||!signer.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))
  throw Error('No authorized deployment spending approver');
 const key=createPublicKey(signer.publicKeyPem),sig=Buffer.from(signature,'base64'),message=baseDeploymentPermitBytes(p);
 if(key.asymmetricKeyType!=='ed25519'||sig.length!==64||sig.toString('base64')!==signature||!verify(null,message,key,sig))
  throw Error('Invalid inactive deployment approval signature');
 if(!Buffer.isBuffer(rehearsalBytes)||!rehearsalBytes.length||rehearsalBytes.length>65_536||sha(rehearsalBytes)!==p.rehearsalDigest)
  throw Error('Gas rehearsal differs from signed evidence');
 const rehearsal=decode(rehearsalBytes);
 if(!exact(rehearsal,['schemaVersion','chainId','originalPlanSha256','creations'])||rehearsal.schemaVersion!==1||
  rehearsal.chainId!=='8453'||rehearsal.originalPlanSha256!==p.originalPlanSha256||
  !Array.isArray(rehearsal.creations)||rehearsal.creations.length!==scope.steps.length||
  rehearsal.creations.some((r,i)=>!exact(r,['role','initCodeHash','gasUsed'])||r.role!==scope.steps[i].role||
   r.initCodeHash!==scope.steps[i].initCodeHash||!uint(r.gasUsed,64)||BigInt(r.gasUsed)<21_000n||BigInt(r.gasUsed)>BigInt(p.fees[i].gasLimit)))
  throw Error('Signed gas rehearsal does not support the exact constructor limits');
 return {p,total,authorizationDigest:sha(Buffer.concat([message,sig]))};
}

/** Verifies an expiring user-approved spend envelope and emits unsigned type-2 payloads. */
export async function prepareAuthorizedBaseDeployment(input){
 const clock=input.clock??Date.now,now=clock();
 const scope=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 const {p,total,authorizationDigest}=verifyBaseDeploymentPermit(input,scope,now);
 const {first,second}=input;
 if([first,second].some(s=>s.state.sourceId!==s.balance.sourceId||s.state.sourceId!==s.fees.sourceId))
  throw Error('Deployment read scopes must correspond to independently configured providers');
 const state=await verifyBaseDeploymentPreflight({...input,first:first.state,second:second.state,nowSeconds:Math.floor(now/1000)});
 const pin={blockHash:state.checkpoint.blockHash,requireCanonical:true};
 const balances=await Promise.all([first,second].map(source=>source.balance.request('eth_getBalance',[state.sender,pin]).then(chainQuantity)));
 if(balances[0]!==balances[1]||balances[0]<total)throw Error('Finalized sender funding is inconsistent or below the signed fee ceilings');
 const transactions=[];
 for(const [i,step] of scope.steps.entries()){
  const fee=p.fees[i],nonce=Number(step.nonce);
  if(!Number.isSafeInteger(nonce))throw Error('Nonce exceeds locally supported type-2 serialization');
  const tx=Transaction.from({type:2,chainId:8453,nonce,gasLimit:fee.gasLimit,maxFeePerGas:fee.maxFeePerGasWei,
   maxPriorityFeePerGas:fee.maxPriorityFeePerGasWei,to:null,value:0,data:step.data,accessList:[]});
  // Size allowance for signing fields; this is not a network-enforced L1 cap.
  const budgetBytes=String((tx.unsignedSerialized.length-2)/2+80);
  const estimate=await observeBaseFeeOracle(first.fees,second.fees,budgetBytes,fee.gasLimit,()=>Math.floor(clock()/1000));
  if(BigInt(estimate.baseFeeWei)+BigInt(fee.maxPriorityFeePerGasWei)>BigInt(fee.maxFeePerGasWei)||
   BigInt(estimate.l1FeeWei)>BigInt(fee.maximumL1FeeWei)||BigInt(estimate.operatorFeeWei)>BigInt(fee.maximumOperatorFeeWei))
   throw Error('Current Base prices exceed the signed deployment fee limits');
  transactions.push({role:step.role,sender:state.sender,nonce:step.nonce,predictedAddress:step.predictedAddress,
   initCodeHash:step.initCodeHash,unsignedType2:tx.unsignedSerialized,signingDigest:tx.unsignedHash,fee,estimate});
 }
 const lastNonces=await Promise.all([first,second].map(s=>s.state.request('eth_getTransactionCount',[state.sender,'pending']).then(chainQuantity)));
 const finish=clock(),seconds=BigInt(Math.floor(finish/1000));
 if(!Number.isSafeInteger(finish)||finish<now||finish>=p.expiresAtMs||seconds-BigInt(state.checkpoint.timestamp)>3600n||
  transactions.some(t=>seconds-BigInt(t.estimate.blockTimestamp)>60n||seconds<BigInt(t.estimate.blockTimestamp))||
  lastNonces.some(n=>n!==scope.startingNonce))throw Error('Deployment approval, pricing or pending nonce changed during preparation');
 return {status:'UNSIGNED_AUTHORIZED_INACTIVE_BASE_CREATIONS',chainId:'8453',authorizationDigest,
  authorizationId:p.authorizationId,expiresAtMs:p.expiresAtMs,releaseDigest:p.releaseDigest,
  originalPlanSha256:p.originalPlanSha256,externalContractSetDigest:p.externalContractSetDigest,
  checkpoint:state.checkpoint,maximumTotalFeeWei:p.maximumTotalFeeWei,orderedFeeCeilingsWei:String(total),
  finalizedBalanceCoversCeilings:true,onchainAllInFeeCap:false,transactions,signed:false,submitted:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,manifest,externalContractSetDigest,rehearsal,permitFile,trust,expectedTrustDigest,output]=process.argv.slice(2);
  if(process.argv.length!==11||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [planBytes,externalRuntimeManifest,rehearsalBytes,permitBytes,trustBytes]=await Promise.all([
   boundedFile(plan,1_048_576),boundedFile(manifest,65_536),boundedFile(rehearsal,65_536),
   boundedFile(permitFile,65_536),boundedFile(trust,1_048_576)]);
  const input={planBytes,expectedPlanDigest,externalRuntimeManifest,externalContractSetDigest,rehearsalBytes,
   permit:decode(permitBytes),trustBytes,expectedTrustDigest};
  const {sender}=readBaseDeploymentScope(planBytes,expectedPlanDigest);
  const provider=slot=>{
   const config=baseDeploymentProviderConfig(slot);
   return {state:baseDeploymentReadOnlySource(input,config),balance:new HttpsBaseDeploymentBalanceReader(config,sender),
    fees:new HttpsBaseFeeReader(config)};
  };
  const draft=await prepareAuthorizedBaseDeployment({...input,first:provider('FIRST'),second:provider('SECOND')});
  await writeFile(output,JSON.stringify(draft,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote unsigned inactive deployment payloads; no transactions submitted.');
 }catch{
  console.error('No authorized deployment draft written: verify signed approval, rehearsal, provider readbacks and live limits.');
  process.exitCode=1;
 }
}
