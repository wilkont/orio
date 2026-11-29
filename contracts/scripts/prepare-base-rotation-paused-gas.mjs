import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AbiCoder,Interface,keccak256,TypedDataEncoder,verifyTypedData} from 'ethers';
import {boundedFile} from './prepare-base-wallet-factory.mjs';
import {baseDeploymentProviderConfig} from './verify-base-deployment-preflight.mjs';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';
import {HttpsBaseReserveCustodyReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {readBaseLaunchGovernancePolicy,verifyBaseLaunchGovernance} from '../../services/control-foundation/src/base-launch-governance.ts';

const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108',zero='0x'+'0'.repeat(64);
const sha=x=>createHash('sha256').update(x).digest('hex');
const pin=x=>typeof x==='string'&&/^(?!0{64})[0-9a-f]{64}(?![\s\S])/.test(x);
const hash=x=>typeof x==='string'&&/^0x[0-9a-f]{64}(?![\s\S])/.test(x)&&x!==zero;
const address=x=>typeof x==='string'&&/^0x[0-9a-f]{40}(?![\s\S])/.test(x)&&BigInt(x)!==0n;
const uint=x=>typeof x==='string'&&/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(x)&&BigInt(x)<(1n<<256n);
const exact=(o,keys)=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const abi=new Interface(['function configure(address,bool,uint64)','function launchApprovalDigest() view returns(bytes32)',
 'function masterGeneration() view returns(uint256)','function launchAuthority() view returns(address)','function owner() view returns(address)',
 'function executionEnabled() view returns(bool)','function revision() view returns(uint64)','function reservationSigner() view returns(address)',
 'function entryPoint() view returns(address)','function entryPointCodeHash() view returns(bytes32)','function paymaster() view returns(address)',
 'function paymasterCodeHash() view returns(bytes32)','function getDeposit() view returns(uint256)','function balanceOf(address) view returns(uint256)']);
const timelock=new Interface(['function getTimestamp(bytes32) view returns(uint256)','function getOperationState(bytes32) view returns(uint8)',
 'function schedule(address,uint256,bytes,bytes32,bytes32,uint256)']);

function pinned(bytes,expected){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>65_536||!pin(expected)||sha(bytes)!==expected)
  throw Error('Rotation gas artifact differs from its independent pin');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

export function rotationGasSignerChallenge(policySha256,paymaster,signer,{challengeId,issuedAtMs,expiresAtMs}){
 const domain={name:'ORIO Rotation Signer Qualification',version:'1',chainId:8453,verifyingContract:paymaster};
 const types={PausedSignerChallenge:[{name:'policySha256',type:'bytes32'},{name:'signer',type:'address'},
  {name:'challengeId',type:'bytes32'},{name:'issuedAtMs',type:'uint64'},{name:'expiresAtMs',type:'uint64'}]};
 return {domain,types,value:{policySha256:'0x'+policySha256,signer,challengeId,issuedAtMs,expiresAtMs}};
}

/** Possession evidence and a direct-call payload for separate governance review. Never enables sponsorship. */
export async function preparePausedBaseRotationGas({policyBytes,policySha256,openingBytes,fundingBytes,runtimeManifest,proof,first,second,
 governance,clock=Date.now}){
 const p=pinned(policyBytes,policySha256),now=clock();
 if(!exact(p,['schemaVersion','chainId','releaseDigest','contractSetDigest','openingSha256','fundingSha256','signer','challengeId',
   'minimumDepositWei','entryPointCodeHash','paymasterCodeHash'])||p.schemaVersion!==1||p.chainId!=='8453'||
   ![p.releaseDigest,p.contractSetDigest,p.openingSha256,p.fundingSha256].every(pin)||!address(p.signer)||
   ![p.challengeId,p.entryPointCodeHash,p.paymasterCodeHash].every(hash)||!uint(p.minimumDepositWei)||p.minimumDepositWei==='0')
  throw Error('Invalid exact rotation gas setup policy');
 const open=pinned(openingBytes,p.openingSha256),funding=pinned(fundingBytes,p.fundingSha256),deposit=funding.observation,
  checked=deposit?.rotationGasOpening;
 if(open.status!=='BASE_ROTATION_OPENING_EVIDENCE_ONLY'||open.releaseDigest!==p.releaseDigest||open.contractSetDigest!==p.contractSetDigest||
    open.chainId!=='8453'||open.financialExecutionEnabled!==false||open.launchApprovalsVerified!==false||open.treasuryFunded!==false||
    funding.status!=='UNSTAGED_COMPANY_GAS_ACCOUNTING_EVIDENCE'||funding.financialExecutionEnabled!==false||funding.ledgerPosted!==false||
    deposit?.status!=='FINALIZED_BASE_COMPANY_GAS_DEPOSIT_OBSERVED'||deposit.ledgerPosted!==false||deposit.financialExecutionEnabled!==false||
    checked?.contractSetDigest!==p.contractSetDigest||checked.openingSha256!==p.openingSha256||checked.controller!==open.controller||
    checked.paymasterPaused!==true||checked.controllerInactive!==true||checked.entryPoint!==entry||!address(deposit.paymaster)||
    checked.entryPointCodeHash!==p.entryPointCodeHash||checked.paymasterCodeHash!==p.paymasterCodeHash||
    !uint(checked.depositWei)||checked.depositWei!==deposit.entryPointDepositWei||checked.depositWei!==deposit.depositWei||
    funding.command?.depositBeforeWei!=='0'||funding.command?.depositAfterWei!==checked.depositWei||
    funding.command?.depositWei!==checked.depositWei||BigInt(checked.depositWei)<BigInt(p.minimumDepositWei))
  throw Error('Rotation gas funding must match the independently pinned empty opening and minimum deposit');
 const {issuedAtMs,expiresAtMs,signature}=proof??{};
 if(!exact(proof,['challengeId','issuedAtMs','expiresAtMs','signature'])||proof.challengeId!==p.challengeId||
    ![now,issuedAtMs,expiresAtMs].every(x=>Number.isSafeInteger(x)&&x>=0)||issuedAtMs>now||now>=expiresAtMs||expiresAtMs-issuedAtMs>300_000||
    typeof signature!=='string'||!/^0x[0-9a-f]{130}(?![\s\S])/.test(signature))throw Error('Invalid or expired rotation signer challenge');
 const {domain,types,value}=rotationGasSignerChallenge(policySha256,deposit.paymaster,p.signer,proof);
 if(verifyTypedData(domain,types,value,signature).toLowerCase()!==p.signer)throw Error('Rotation gas challenge signer does not match policy');
 const runtime=await verifyRuntimeContractEvidence({chainId:p.chainId,contractSetDigest:p.contractSetDigest},runtimeManifest,first,second,Math.floor(now/1000));
 const roles=new Map(runtime.contracts.map(x=>[x.role,x.address])),controller=roles.get('rotation-controller'),authority=roles.get('launch-authority'),
  paymaster=roles.get('paymaster'),factory=roles.get('wallet-factory');
 if(!authority||!controller||controller!==open.controller||roles.get('controller')||roles.get('entry-point')!==entry||paymaster!==deposit.paymaster||
    factory!==checked.walletFactory||!factory||[...roles.values()].includes(p.signer))throw Error('Rotation gas runtime role identity differs');
 const before=chainObject(checked.checkpoint),fundedHeight=chainObject(deposit).blockNumber;
 if(!uint(before.blockNumber)||!uint(fundedHeight)||BigInt(fundedHeight)>BigInt(before.blockNumber)||
    BigInt(before.blockNumber)>BigInt(runtime.blockNumber))throw Error('Invalid rotation gas funding anchor');
 const anchored={blockHash:runtime.blockHash,requireCanonical:true};
 const evaluate=async reader=>{
  const call=async(to,name,args=[])=>{
   const raw=await reader.request('eth_call',[{to,data:abi.encodeFunctionData(name,args)},anchored]);
   const result=abi.decodeFunctionResult(name,raw);
   if(abi.encodeFunctionResult(name,result)!==raw)throw Error('Noncanonical paused gas contract read');
   return typeof result[0]==='string'?result[0].toLowerCase():result[0];
  };
  const [entryCode,pmCode,signerCode]=await Promise.all([entry,paymaster,p.signer].map(a=>reader.request('eth_getCode',[a,anchored])));
  if(signerCode!=='0x'||![entryCode,pmCode].every(code=>typeof code==='string'&&code.length<=49_154&&/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code))||
     keccak256(entryCode)!==p.entryPointCodeHash||keccak256(pmCode)!==p.paymasterCodeHash)
   throw Error('Rotation entry point/paymaster code or EOA reservation signer changed');
  const required=[[controller,'launchApprovalDigest',zero],[controller,'masterGeneration',0n],[controller,'launchAuthority',authority],
   [paymaster,'owner',authority],[paymaster,'executionEnabled',false],[paymaster,'revision',0n],
   [paymaster,'reservationSigner','0x'+'0'.repeat(40)],[paymaster,'entryPoint',entry],[paymaster,'entryPointCodeHash',p.entryPointCodeHash],
   [factory,'entryPoint',entry],[factory,'paymaster',paymaster],[factory,'entryPointCodeHash',p.entryPointCodeHash],
   [factory,'paymasterCodeHash',p.paymasterCodeHash],[paymaster,'getDeposit',BigInt(checked.depositWei)],
   [entry,'balanceOf',BigInt(checked.depositWei),[paymaster]]];
  for(const [to,name,expected,args] of required)if(await call(to,name,args)!==expected)throw Error('Rotation paused gas state differs: '+name);
  for(const [height,blockHash,time] of [[fundedHeight,deposit.blockHash,BigInt(deposit.includedAtMs)/1000n],
   [before.blockNumber,before.blockHash,null],[runtime.blockNumber,runtime.blockHash,BigInt(runtime.blockTimestamp)]]){
   const block=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(height).toString(16),false]));
   if(chainHash(block.hash)!==chainHash(blockHash)||chainQuantity(block.number)!==BigInt(height)||time!==null&&chainQuantity(block.timestamp)!==time)
    throw Error('Rotation paused gas evidence anchor changed');
  }
 };
 const checks=await Promise.allSettled([evaluate(first),evaluate(second)]);
 for(const result of checks)if(result.status==='rejected')throw result.reason;
 const callData=abi.encodeFunctionData('configure',[p.signer,false,0]);
 let schedulePreview;
 if(governance){
  const reviewed=pinned(governance.bytes,governance.sha256);
  if(!exact(reviewed,['schemaVersion','contractSetDigest','baseGovernance'])||reviewed.contractSetDigest!==p.contractSetDigest)
   throw Error('Rotation governance policy does not bind the exact contract set');
  const policy=readBaseLaunchGovernancePolicy(governance.bytes);
  const call=async (to,data)=>{
   const [a,b]=await Promise.all([first,second].map(reader=>reader.request('eth_call',[{to,data},anchored])));
   if(typeof a!=='string'||a!==b||!/^0x[0-9a-f]{64}(?![\s\S])/.test(a))throw Error('Paused gas timelock readback disagrees');
   return a.slice(2);
  };
  await verifyBaseLaunchGovernance(authority,policy,call);
  // Independent of refreshed possession evidence; repeated previews for the
  // same immutable operation have the same salt and ID.
  const salt='0x'+sha(Buffer.from(JSON.stringify(['ORIO-BASE-ROTATION-PAUSED-GAS/v1',p.contractSetDigest,authority,paymaster,callData])));
  const operationId=keccak256(AbiCoder.defaultAbiCoder().encode(['address','uint256','bytes','bytes32','bytes32'],
   [paymaster,0,callData,zero,salt]));
  const [stamp,state]=await Promise.all(['getTimestamp','getOperationState'].map(name=>call(authority,timelock.encodeFunctionData(name,[operationId]))));
  if(BigInt('0x'+stamp)!==0n||BigInt('0x'+state)!==0n)throw Error('Exact paused gas operation is already known to the timelock');
  const height='0x'+BigInt(runtime.blockNumber).toString(16);
  await Promise.all([first,second].map(async reader=>{
   const b=chainObject(await reader.request('eth_getBlockByNumber',[height,false]));
   if(chainHash(b.hash)!==runtime.blockHash||chainQuantity(b.number)!==BigInt(runtime.blockNumber)||
       chainQuantity(b.timestamp)!==BigInt(runtime.blockTimestamp))throw Error('Paused gas timelock anchor changed');
  }));
  schedulePreview={status:'UNSIGNED_ROTATION_PAUSED_GAS_SCHEDULE_PREVIEW',to:authority,valueWei:'0',operationId,salt,predecessor:zero,
   governancePolicySha256:governance.sha256,minimumDelaySeconds:policy.delaySeconds,
   data:timelock.encodeFunctionData('schedule',[paymaster,0,callData,zero,salt,policy.delaySeconds]),
   executionDrafted:false,onchainChallengeExpiryEnforced:false};
 }
 const finish=clock();
 if(!Number.isSafeInteger(finish)||finish<now||finish>=expiresAtMs||BigInt(Math.floor(finish/1000))-BigInt(runtime.blockTimestamp)>3600n)
  throw Error('Rotation paused gas evidence expired before completion');
 return {status:'UNSIGNED_ROTATION_PAUSED_GAS_CONFIG_DRAFT',chainId:'8453',releaseDigest:p.releaseDigest,
  contractSetDigest:p.contractSetDigest,policySha256,openingSha256:p.openingSha256,fundingSha256:p.fundingSha256,
  controller,authority,paymaster,factory,signer:p.signer,challengeDigest:TypedDataEncoder.hash(domain,types,value),expiresAtMs,
  depositWei:checked.depositWei,checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash},
  proposedCall:{to:paymaster,valueWei:'0',data:callData,
   expectedCurrentRevision:'0',expectedResultRevision:'1',sponsorshipEnabled:false},
  ...(schedulePreview?{schedulePreview}:{}),
  governanceApproved:false,hostedSignerQualified:false,hostedLedgerReconciled:false,submitted:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [bundle,policySha256,output,mode,governanceSha256]=process.argv.slice(2);
  if(!(process.argv.length===5||process.argv.length===7&&mode==='--schedule-preview'&&pin(governanceSha256))||!output?.endsWith('.json'))
   throw Error('Invalid argument count');
  const [policyBytes,openingBytes,fundingBytes,runtimeManifest,proofBytes]=await Promise.all([
   'rotation-gas-policy.json','rotation-opening.json','rotation-gas-funding.json','runtime-contracts.json','rotation-gas-signer-proof.json',
  ].map(file=>boundedFile(join(bundle,file),65_536)));
  const proof=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(proofBytes));
  const governance=mode==='--schedule-preview'?{bytes:await boundedFile(join(bundle,'rotation-gas-governance.json'),65_536),sha256:governanceSha256}:undefined;
  const reader=slot=>new HttpsBaseReserveCustodyReader(baseDeploymentProviderConfig(slot));
  const draft=await preparePausedBaseRotationGas({policyBytes,policySha256,openingBytes,fundingBytes,runtimeManifest,proof,
   first:reader('FIRST'),second:reader('SECOND'),governance});
  await writeFile(output,JSON.stringify(draft,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote one unsigned paused gas configuration draft; nothing scheduled or submitted.');
 }catch{
  console.error('No paused gas draft written: verify policy pins, signer proof, funding evidence and finalized runtime.');
  process.exitCode=1;
 }
}
