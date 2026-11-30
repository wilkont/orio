import {createHash,createPublicKey,verify} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {sha256,Transaction} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {rotationPreflightReader,verifyBaseRotationPreflight} from './verify-base-rotation-preflight.mjs';
import {readPinnedRotationHandoff} from '../sdk/base-rotation-deployment.mjs';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {HttpsBaseDeploymentBalanceReader,HttpsBaseFeeReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {observeBaseFeeOracle} from '../../services/control-foundation/src/base-network-fees.ts';

const sha=x=>createHash('sha256').update(x).digest('hex');
const decode=x=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(x));
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x)&&x!=='0'.repeat(64);
const exact=(x,fields)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&
 fields.every(field=>Object.hasOwn(x,field));
const uint=x=>typeof x==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(x)&&BigInt(x)<(1n<<256n);
const fields=['schemaVersion','purpose','chainId','handoffSha256','releaseDigest','externalContractSetDigest','trustDigest',
 'authorizationId','signerId','issuedAtMs','expiresAtMs','gasLimit','maxFeePerGasWei','maxPriorityFeePerGasWei',
 'maximumL1FeeWei','maximumOperatorFeeWei','maximumTotalFeeWei'];
export const rotationSpendPermitBytes=p=>Buffer.from(JSON.stringify(['ORIO-BASE-INACTIVE-ROTATION-CREATION/v1',...fields.map(k=>p[k])]));

export function verifyRotationSpendPermit({handoff,handoffSha256,permit,trustBytes,expectedTrustDigest},now){
 const h=readPinnedRotationHandoff(handoff,handoffSha256),fail=()=>Error('Invalid exact rotation deployment spend authorization');
 if(!exact(permit,['payload','signature']))throw fail();
 const {payload:p,signature}=permit;
 if(!exact(p,fields)||p.schemaVersion!==1||p.purpose!=='BASE_INACTIVE_ROTATION_CREATION'||p.chainId!==h.chainId||
    p.handoffSha256!==handoffSha256||p.releaseDigest!==h.releaseDigest||p.externalContractSetDigest!==h.externalContractSetDigest||
    !digest(p.trustDigest)||p.trustDigest!==expectedTrustDigest||!digest(p.authorizationId)||
    typeof p.signerId!=='string'||!/^[A-Za-z0-9:_-]{1,100}(?![\s\S])/.test(p.signerId)||
    ![now,p.issuedAtMs,p.expiresAtMs].every(t=>Number.isSafeInteger(t)&&t>=0)||p.issuedAtMs>now||p.expiresAtMs<=now||
    p.expiresAtMs-p.issuedAtMs>86_400_000||BigInt(p.expiresAtMs)>BigInt(h.replacement.deadline)*1000n||
    !fields.slice(11).every(k=>uint(p[k]))||BigInt(p.gasLimit)<21_000n||BigInt(p.gasLimit)>16_777_216n||
    p.maxFeePerGasWei==='0'||BigInt(p.maxPriorityFeePerGasWei)>BigInt(p.maxFeePerGasWei)||p.maximumL1FeeWei==='0'||
    typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==(?![\s\S])/.test(signature))throw fail();
 const ceiling=BigInt(p.gasLimit)*BigInt(p.maxFeePerGasWei)+BigInt(p.maximumL1FeeWei)+BigInt(p.maximumOperatorFeeWei);
 if(ceiling>BigInt(p.maximumTotalFeeWei))throw Error('Rotation fee components exceed the authorized aggregate');
 if(!Buffer.isBuffer(trustBytes)||!trustBytes.length||trustBytes.length>1_048_576||sha(trustBytes)!==expectedTrustDigest)
  throw Error('Untrusted rotation finance signer registry');
 const registry=decode(trustBytes);
 if(!Array.isArray(registry)||!registry.length||registry.length>100||registry.some(r=>!r||typeof r.id!=='string')||
    new Set(registry.map(r=>r.id)).size!==registry.length)throw Error('Invalid rotation finance signer registry');
 const signer=registry.find(s=>s.id===p.signerId);
 if(!signer||signer.revoked!==false||!Array.isArray(signer.roles)||!signer.roles.includes('financial')||
    typeof signer.publicKeyPem!=='string'||!signer.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))
  throw Error('No active rotation spending approver');
 const key=createPublicKey(signer.publicKeyPem),sig=Buffer.from(signature,'base64'),message=rotationSpendPermitBytes(p);
 if(key.asymmetricKeyType!=='ed25519'||sig.length!==64||sig.toString('base64')!==signature||!verify(null,message,key,sig))
  throw Error('Invalid rotation spending approval signature');
 return {h,p,ceiling,authorizationDigest:sha(Buffer.concat([message,sig]))};
}

export function exactUnsignedRotationCreation(h,p){
 const nonce=Number(h.nonce);
 if(!Number.isSafeInteger(nonce))throw Error('Rotation deployer nonce cannot be serialized exactly');
 return Transaction.from({type:2,chainId:8453,nonce,gasLimit:p.gasLimit,maxFeePerGas:p.maxFeePerGasWei,
  maxPriorityFeePerGas:p.maxPriorityFeePerGasWei,to:null,value:0,data:h.initCode,accessList:[]});
}

/** Validate an expiring fee authorization. Only unbroadcast, unsigned type-2 bytes can leave this boundary. */
export async function prepareAuthorizedBaseRotation(input){
 const clock=input.clock??Date.now,now=clock(),{h,p,ceiling,authorizationDigest}=verifyRotationSpendPermit(input,now);
 const {first,second}=input,providers=[first,second];
 if(providers.some(x=>x.state.sourceId!==x.balance.sourceId||x.state.sourceId!==x.fees.sourceId))
  throw Error('Rotation state, funding and fee readers must share each configured provider identity');
 const state=await verifyBaseRotationPreflight({...input,first:first.state,second:second.state,gasLimit:p.gasLimit,nowSeconds:Math.floor(now/1000)});
 const pin={blockHash:state.checkpoint.blockHash,requireCanonical:true};
 const balances=await Promise.all(providers.map(z=>z.balance.request('eth_getBalance',[h.deployer,pin]).then(chainQuantity)));
 if(balances[0]!==balances[1]||balances[0]<ceiling)throw Error('Finalized rotation deployer balance disagrees or is below the authorized fee envelope');
 const tx=exactUnsignedRotationCreation(h,p);
 const budgetBytes=String((tx.unsignedSerialized.length-2)/2+80);
 const estimate=await observeBaseFeeOracle(first.fees,second.fees,budgetBytes,p.gasLimit,()=>Math.floor(clock()/1000));
 if(state.feeOracle?.address!==estimate.oracle)throw Error('Rotation fee oracle is missing from the pinned external manifest');
 if(BigInt(estimate.blockNumber)<BigInt(state.checkpoint.blockNumber)||
    estimate.blockNumber===state.checkpoint.blockNumber&&estimate.blockHash!==state.checkpoint.blockHash)
  throw Error('Rotation fee pricing precedes or conflicts with the finalized preflight');
 if(BigInt(estimate.baseFeeWei)+BigInt(p.maxPriorityFeePerGasWei)>BigInt(p.maxFeePerGasWei)||
    BigInt(estimate.l1FeeWei)>BigInt(p.maximumL1FeeWei)||BigInt(estimate.operatorFeeWei)>BigInt(p.maximumOperatorFeeWei))
  throw Error('Current Base fees exceed the signed rotation deployment ceilings');
 await Promise.all(providers.map(async ({state:reader})=>{
  const [code,pending,again]=await Promise.all([
   reader.request('eth_getCode',[estimate.oracle,{blockHash:estimate.blockHash,requireCanonical:true}]),
   reader.request('eth_getTransactionCount',[h.deployer,'pending']),
   reader.request('eth_getBlockByNumber',['0x'+BigInt(state.checkpoint.blockNumber).toString(16),false]),
  ]);
  if(typeof code!=='string'||code.length>49_154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
     sha256(code).slice(2)!==state.feeOracle.runtimeSha256)throw Error('Rotation fee oracle runtime drifted at the pricing anchor');
  if(chainQuantity(pending)!==BigInt(h.nonce))throw Error('Rotation deployer nonce changed after fee observation');
  const block=chainObject(again);
  if(chainHash(block.hash)!==pin.blockHash||chainQuantity(block.number)!==BigInt(state.checkpoint.blockNumber)||
     chainQuantity(block.timestamp)!==BigInt(state.checkpoint.blockTimestamp))throw Error('Rotation funding checkpoint changed');
 }));
 const finish=clock(),observedAt=Number(estimate.blockTimestamp)*1000,validUntilMs=Math.min(p.expiresAtMs,observedAt+60_000,
  Number(state.checkpoint.blockTimestamp)*1000+3_600_000);
 if(!Number.isSafeInteger(finish)||!Number.isSafeInteger(validUntilMs)||finish<now||finish<observedAt||finish>=validUntilMs)
  throw Error('Rotation permit or live evidence expired while preparing the transaction');
 return {status:'UNSIGNED_SPEND_APPROVED_INACTIVE_BASE_ROTATION_CREATION',chainId:'8453',authorizationId:p.authorizationId,
  authorizationDigest,validUntilMs,handoffSha256:p.handoffSha256,releaseDigest:p.releaseDigest,
  externalContractSetDigest:p.externalContractSetDigest,sender:h.deployer,nonce:h.nonce,controller:h.controller,
  initCodeKeccak256:h.initCodeKeccak256,checkpoint:state.checkpoint,simulation:state.observations.creation,
  feeEnvelope:{gasLimit:p.gasLimit,maxFeePerGasWei:p.maxFeePerGasWei,maxPriorityFeePerGasWei:p.maxPriorityFeePerGasWei,
   maximumL1FeeWei:p.maximumL1FeeWei,maximumOperatorFeeWei:p.maximumOperatorFeeWei,maximumTotalFeeWei:p.maximumTotalFeeWei,
   componentCeilingsWei:String(ceiling),finalizedBalanceCoversCeilings:true,onchainAllInFeeCap:false,
   oracleRuntimeSha256:state.feeOracle.runtimeSha256,estimate},
  unsignedType2:tx.unsignedSerialized,signingDigest:tx.unsignedHash,signed:false,submitted:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [input,handoffSha256,manifest,permitFile,trust,expectedTrustDigest,output]=process.argv.slice(2);
  if(process.argv.length!==9||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [handoff,externalManifest,permitBytes,trustBytes]=await Promise.all([boundedFile(input,128_000),boundedFile(manifest,65_536),
   boundedFile(permitFile,65_536),boundedFile(trust,1_048_576)]);
  const permit=decode(permitBytes),args={handoff,handoffSha256,externalManifest,permit,trustBytes,expectedTrustDigest};
  const {h,p}=verifyRotationSpendPermit(args,Date.now());
  const provider=slot=>{
   const config=baseDeploymentProviderConfig(slot);
   return {state:rotationPreflightReader(handoff,handoffSha256,p.gasLimit,config),
    balance:new HttpsBaseDeploymentBalanceReader(config,h.deployer),fees:new HttpsBaseFeeReader(config)};
  };
  const report=await prepareAuthorizedBaseRotation({...args,first:provider('FIRST'),second:provider('SECOND')});
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('One spend-approved unsigned rotation creation drafted; nothing signed or submitted.');
 }catch{
  console.error('No rotation authorization draft written: verify the permit, current fees, finalized funding and preflight.');
  process.exitCode=1;
 }
}
