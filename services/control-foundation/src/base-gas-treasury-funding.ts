import { createHash,createPublicKey,verify } from 'node:crypto';
import { chainAddress,chainHash,chainObject,chainQuantity,finalizedLog,finalizedReceipt } from './chain-evidence.ts';
import type { BaseTreasuryReader } from './chain-rpc.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';
import type { Deployment } from './release.ts';

const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const baseFeeOracle='0x420000000000000000000000000000000000000f';
const selector='0xd0e30db0';
const deposited='0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4';
const sha=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
const word=(v:string|bigint)=>BigInt(v).toString(16).padStart(64,'0');
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const nonzero=/^0x[0-9a-f]{40}(?![\s\S])/;
const integer=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const exact=(o:Record<string,unknown>,keys:readonly string[])=>Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const is=(v:unknown,re:RegExp):v is string=>typeof v==='string'&&re.test(v);
const unsigned=(v:unknown,bits:number):v is string=>is(v,integer)&&BigInt(v)<1n<<BigInt(bits);
const addr=(v:unknown):v is string=>is(v,nonzero)&&BigInt(v)!==0n;

export interface BaseGasFundingPermit {
 schemaVersion:1;purpose:'BASE_COMPANY_GAS_DEPOSIT';chainId:'8453';projectId:string;releaseDigest:string;contractSetDigest:string;
 authorityDigest:string;authorizationId:string;signerId:string;issuedAt:number;expiresAt:number;
 sender:string;senderNonce:string;paymaster:string;depositWei:string;expectedDepositBeforeWei:string;maximumDepositAfterWei:string;
 gasLimit:string;maxFeePerGasWei:string;maxPriorityFeePerGasWei:string;maximumNetworkFeeWei:string;
}
const fields=['schemaVersion','purpose','chainId','projectId','releaseDigest','contractSetDigest','authorityDigest','authorizationId',
 'signerId','issuedAt','expiresAt','sender','senderNonce','paymaster','depositWei','expectedDepositBeforeWei','maximumDepositAfterWei',
 'gasLimit','maxFeePerGasWei','maxPriorityFeePerGasWei','maximumNetworkFeeWei'] as const;
export const baseGasFundingApprovalBytes=(permit:BaseGasFundingPermit)=>Buffer.from(JSON.stringify([
 'ORIO-BASE-COMPANY-GAS-DEPOSIT/v1',...fields.map(k=>permit[k]),
]));

/** Verify the exact treasury approval independently from issuance approvals.
 * The reported sender must still be established as company capital by the approver. */
export function readBaseGasFundingApproval(input:unknown,trust:Buffer,expectedTrustDigest:string){
 const envelope=chainObject(input),p=chainObject(envelope.payload);
 if(!exact(envelope,['payload','signature'])||!exact(p,fields)||p.schemaVersion!==1||p.purpose!=='BASE_COMPANY_GAS_DEPOSIT'||
    p.chainId!=='8453'||!is(p.projectId,/^[a-z][a-z0-9-]{4,28}[a-z0-9](?![\s\S])/)||
    ![p.releaseDigest,p.contractSetDigest,p.authorityDigest,p.authorizationId].every(d=>is(d,digest)&&d!=='0'.repeat(64))||
    !is(p.signerId,/^[A-Za-z0-9:_-]{1,100}(?![\s\S])/)||typeof p.issuedAt!=='number'||typeof p.expiresAt!=='number'||
    !Number.isSafeInteger(p.issuedAt)||!Number.isSafeInteger(p.expiresAt)||p.issuedAt<0||p.expiresAt<=p.issuedAt||
    p.expiresAt-p.issuedAt>86_400_000||!addr(p.sender)||!addr(p.paymaster)||p.sender===p.paymaster||
    !unsigned(p.senderNonce,64)||!unsigned(p.depositWei,256)||p.depositWei==='0'||!unsigned(p.expectedDepositBeforeWei,256)||
    !unsigned(p.maximumDepositAfterWei,256)||BigInt(p.expectedDepositBeforeWei)+BigInt(p.depositWei)>BigInt(p.maximumDepositAfterWei)||
    !unsigned(p.gasLimit,64)||BigInt(p.gasLimit)<21000n||BigInt(p.gasLimit)>100_000_000n||
    !unsigned(p.maxFeePerGasWei,256)||p.maxFeePerGasWei==='0'||!unsigned(p.maxPriorityFeePerGasWei,256)||
    BigInt(p.maxPriorityFeePerGasWei)>BigInt(p.maxFeePerGasWei)||!unsigned(p.maximumNetworkFeeWei,256)||
    BigInt(p.gasLimit)*BigInt(p.maxFeePerGasWei)>=BigInt(p.maximumNetworkFeeWei)||
    !is(envelope.signature,/^[A-Za-z0-9+/]{86}==(?![\s\S])/))
  throw Error('Invalid exact company treasury approval');
 if(!Buffer.isBuffer(trust)||!trust.length||trust.length>1_048_576||p.authorityDigest!==expectedTrustDigest||sha(trust)!==expectedTrustDigest)
  throw Error('Untrusted company treasury signer registry');
 const registry:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(trust));
 if(!Array.isArray(registry)||!registry.length||registry.length>100||registry.some(r=>!r||typeof r!=='object')||
  new Set(registry.map(r=>r.id)).size!==registry.length)throw Error('Invalid company treasury signer registry');
 const signer=registry.find(r=>r.id===p.signerId);
 if(!signer||signer.revoked!==false||!Array.isArray(signer.roles)||!signer.roles.includes('financial')||
    typeof signer.publicKeyPem!=='string'||!signer.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))
  throw Error('No authorized company treasury signer');
 const permit=structuredClone(p) as unknown as BaseGasFundingPermit;
 const message=baseGasFundingApprovalBytes(permit),signature=Buffer.from(envelope.signature,'base64'),key=createPublicKey(signer.publicKeyPem);
 if(signature.length!==64||signature.toString('base64')!==envelope.signature||key.asymmetricKeyType!=='ed25519'||
    !verify(null,message,key,signature))throw Error('Invalid company treasury signature');
 return {permit,authorizationDigest:sha(Buffer.concat([message,signature]))};
}
type Input={approval:unknown;trust:Buffer;expectedTrustDigest:string;deployment:Deployment;runtimeManifest:Buffer;
 first:BaseTreasuryReader;second:BaseTreasuryReader;clock?:()=>number;
 rotationOpening?:{bytes:Buffer;sha256:string}};

function readRotationGasScope(input:Input,role:Map<string,string>,runtime:{blockNumber:string;blockHash:string},permit:BaseGasFundingPermit){
 const rotation=role.get('rotation-controller'),fixed=role.get('controller');
 if(rotation&&fixed)throw Error('Ambiguous controller profile for Base gas funding');
 if(!rotation){
  if(input.rotationOpening)throw Error('Rotation opening evidence is not allowed for a fixed-master release');
  return null;
 }
 const opening=input.rotationOpening;
 if(!opening||!Buffer.isBuffer(opening.bytes)||!opening.bytes.length||opening.bytes.length>65_536||
    !is(opening.sha256,digest)||sha(opening.bytes)!==opening.sha256)throw Error('Pinned rotation opening evidence is required for gas funding');
 const data=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(opening.bytes))),c=chainObject(data.checkpoint);
 const walletFactory=role.get('wallet-factory');
 if(data.status!=='BASE_ROTATION_OPENING_EVIDENCE_ONLY'||data.chainId!==permit.chainId||data.releaseDigest!==permit.releaseDigest||
    data.contractSetDigest!==permit.contractSetDigest||data.controller!==rotation||data.launchApprovalsVerified!==false||
    data.financialExecutionEnabled!==false||data.treasuryFunded!==false||!addr(walletFactory)||!unsigned(c.blockNumber,64)||!unsigned(c.timestamp,64)||
    c.blockNumber==='0'||BigInt(runtime.blockNumber)<BigInt(c.blockNumber)||
    runtime.blockNumber===c.blockNumber&&runtime.blockHash!==chainHash(c.blockHash)||permit.expectedDepositBeforeWei!=='0')
  throw Error('Rotation gas funding does not match the empty opening release and factory');
 return {controller:rotation,walletFactory,openingSha256:opening.sha256,blockNumber:c.blockNumber,blockHash:chainHash(c.blockHash),timestamp:c.timestamp};
}

async function observe(input:Input,permit:BaseGasFundingPermit,now:number){
 if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid treasury observation clock');
 const d=input.deployment;
 if(d?.mode!=='public-live'||d.chainId!==permit.chainId||d.projectId!==permit.projectId||
    d.releaseDigest!==permit.releaseDigest||d.contractSetDigest!==permit.contractSetDigest)
  throw Error('Funding does not match the exact chosen production release');
 const runtime=await verifyRuntimeContractEvidence({chainId:permit.chainId,contractSetDigest:permit.contractSetDigest},
  input.runtimeManifest,input.first,input.second,Math.floor(now/1000));
 const roles=new Map(runtime.contracts.map(x=>[x.role,x.address]));
 const rotation=readRotationGasScope(input,roles,runtime,permit);
 const controller=rotation?.controller??roles.get('controller'),authority=roles.get('launch-authority');
 if(roles.get('entry-point')!==entry||roles.get('paymaster')!==permit.paymaster||!controller||!authority||
    [...roles.values()].includes(permit.sender))throw Error('Funding permit differs from the approved deployment or company sender');
 return {runtime,controller,authority,rotation};
}

async function verifyPausedRotationGasState(input:Input,p:BaseGasFundingPermit,scope:Awaited<ReturnType<typeof observe>>,expectedDeposit:string,
 checkpoint:Pick<Awaited<ReturnType<typeof observe>>['runtime'],'blockNumber'|'blockHash'|'blockTimestamp'>=scope.runtime){
 const {runtime,controller,authority,rotation}=scope;
 if(!rotation)return null;
 const pin={blockHash:checkpoint.blockHash,requireCanonical:true};
 const fundingRuntimes=runtime.contracts.filter(c=>[controller,authority,p.paymaster,rotation.walletFactory,entry].includes(c.address));
 const checks=await Promise.allSettled([input.first,input.second].map(async reader=>{
  if(checkpoint.blockHash!==runtime.blockHash){
   await Promise.all(fundingRuntimes.map(async contract=>{
    const code=await reader.request('eth_getCode',[contract.address,pin]);
    if(typeof code!=='string'||code.length>49_154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
       sha(Buffer.from(code.slice(2),'hex'))!==contract.runtimeSha256)throw Error('Funding block runtime differs from the approved deployment');
   }));
  }
  const call=async(to:string,data:string)=>{
   const raw=await reader.request('eth_call',[{to,data},pin]);
   if(!is(raw,/^0x[0-9a-f]{64}(?![\s\S])/))throw Error('Incomplete canonical rotation gas response');
   return raw;
  };
  const [launched,generation,authorityBinding,owner,enabled,revision,signer,point,factoryPoint,factoryMaster,pointHash,factoryPointHash,
   factoryPaymasterHash,entryDeposit,paymasterDeposit]=await Promise.all([
   call(controller,'0x3c2b3f54'),call(controller,'0xf4759746'),call(controller,'0x4b178bd3'),call(p.paymaster,'0x8da5cb5b'),
   call(p.paymaster,'0xc7dee18f'),call(p.paymaster,'0x7cc96380'),call(p.paymaster,'0x011a423c'),
   call(p.paymaster,'0xb0d691fe'),call(rotation.walletFactory,'0xb0d691fe'),
   call(rotation.walletFactory,'0x16e4cbf9'),call(p.paymaster,'0xbc98cdec'),call(rotation.walletFactory,'0xbc98cdec'),
   call(rotation.walletFactory,'0xd47f3d3e'),call(entry,'0x70a08231'+word(p.paymaster)),call(p.paymaster,'0xc399ec88'),
  ]);
  if([launched,generation,enabled].some(n=>BigInt(n)!==0n)||authorityBinding!=='0x'+word(authority)||owner!==authorityBinding)
   throw Error('Rotation controller and governance-owned paymaster must stay paused');
  if(BigInt(revision)!==0n||BigInt(signer)!==0n)throw Error('Rotation opening paymaster was previously configured');
  if(point!=='0x'+word(entry)||factoryPoint!==point||factoryMaster!=='0x'+word(p.paymaster)||pointHash!==factoryPointHash||
     BigInt(pointHash)===0n||BigInt(factoryPaymasterHash)===0n)throw Error('Rotation paymaster and wallet factory bindings differ');
  if(entryDeposit!=='0x'+word(expectedDeposit)||paymasterDeposit!==entryDeposit)
   throw Error('Rotation EntryPoint and paymaster deposits do not match the exact opening amount');
  for(const [height,hash,time] of [[rotation.blockNumber,rotation.blockHash,rotation.timestamp],
   [checkpoint.blockNumber,checkpoint.blockHash,checkpoint.blockTimestamp]] as const){
   const anchor=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(height).toString(16),false]));
   if(chainHash(anchor.hash)!==hash||chainQuantity(anchor.number)!==BigInt(height)||chainQuantity(anchor.timestamp)!==BigInt(time))
    throw Error('Rotation funding checkpoint changed');
  }
  return {entryPointCodeHash:pointHash,paymasterCodeHash:factoryPaymasterHash};
 }));
 for(const r of checks)if(r.status==='rejected')throw r.reason;
 const a=checks[0],b=checks[1];
 if(a?.status!=='fulfilled'||b?.status!=='fulfilled'||JSON.stringify(a.value)!==JSON.stringify(b.value))
  throw Error('Rotation funding binding providers disagree');
 return {openingSha256:rotation.openingSha256,contractSetDigest:runtime.contractSetDigest,
  controller,walletFactory:rotation.walletFactory,entryPoint:entry,depositWei:expectedDeposit,...a.value,
  checkpoint:{blockNumber:checkpoint.blockNumber,blockHash:checkpoint.blockHash},controllerInactive:true,paymasterPaused:true,
  runtimeCodeHashesProvenByManifest:true,constructorGetterHashesObservedOnly:true,hostedLedgerReconciled:false};
}

/** Prepare only one unsigned transaction; never sign or submit it. */
export async function draftBaseGasTreasuryDeposit(input:Input){
 const clock=input.clock??Date.now,now=clock();
 const {permit:p,authorizationDigest}=readBaseGasFundingApproval(input.approval,input.trust,input.expectedTrustDigest);
 if(now<p.issuedAt||now>=p.expiresAt)throw Error('Company treasury approval is outside its window');
 const scope=await observe(input,p,now),{runtime,controller,authority}=scope;
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 await Promise.all([input.first,input.second].map(async r=>{
  const call=(to:string,data:string)=>r.request('eth_call',[{to,data},pin]);
  const [launch,enabled,owner,point,firstDeposit,secondDeposit,finalizedNonce,pendingNonce,senderCode]=await Promise.all([
   call(controller,'0x3c2b3f54'),call(p.paymaster,'0xc7dee18f'),call(p.paymaster,'0x8da5cb5b'),call(p.paymaster,'0xb0d691fe'),
   call(entry,'0x70a08231'+word(p.paymaster)),call(p.paymaster,'0xc399ec88'),
   r.request('eth_getTransactionCount',[p.sender,pin]),r.request('eth_getTransactionCount',[p.sender,'pending']),
   r.request('eth_getCode',[p.sender,pin]),
  ]);
  if(launch!=='0x'+word(0n)||enabled!=='0x'+word(0n)||owner!=='0x'+word(authority)||point!=='0x'+word(entry))
   throw Error('Funding requires the approved inactive controller and paused governance-owned paymaster');
  if(firstDeposit!=='0x'+word(p.expectedDepositBeforeWei)||secondDeposit!==firstDeposit)
   throw Error('Company gas deposit baseline changed or does not reconcile');
  if(chainQuantity(finalizedNonce)!==BigInt(p.senderNonce)||chainQuantity(pendingNonce)!==BigInt(p.senderNonce))
   throw Error('Company funding nonce is already used, pending, or disagrees with approval');
  if(senderCode!=='0x')throw Error('This funding draft requires a company EOA without delegated code');
 }));
 const rotationGasOpening=await verifyPausedRotationGasState(input,p,scope,p.expectedDepositBeforeWei);
 const finished=clock();
 if(!Number.isSafeInteger(finished)||finished<now||finished>=p.expiresAt)throw Error('Company treasury approval expired during observation');
 return {status:'UNSIGNED_BASE_COMPANY_GAS_DEPOSIT' as const,chainId:p.chainId,authorizationId:p.authorizationId,
  authorizationDigest,expiresAt:p.expiresAt,contractSetDigest:p.contractSetDigest,
  transaction:{type:'2',from:p.sender,to:p.paymaster,data:selector,valueWei:p.depositWei,nonce:p.senderNonce,accessList:[],
   gasLimit:p.gasLimit,maxFeePerGasWei:p.maxFeePerGasWei,maxPriorityFeePerGasWei:p.maxPriorityFeePerGasWei},
  maximumNetworkFeeWei:p.maximumNetworkFeeWei,networkFeeCapEnforcedOnChain:false,
  expectedDepositAfterWei:String(BigInt(p.expectedDepositBeforeWei)+BigInt(p.depositWei)),
  ...(rotationGasOpening?{rotationGasOpening}:{}),
  checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash},signed:false,submitted:false,financialExecutionEnabled:false};
}

/** Read-only verification of an owner-submitted canonical receipt. It never posts funds. */
export async function verifyBaseGasTreasuryDeposit(input:Input&{transactionHash:string;logIndex:string}){
 const {permit:p,authorizationDigest}=readBaseGasFundingApproval(input.approval,input.trust,input.expectedTrustDigest);
 const transactionHash=chainHash(input.transactionHash);
 if(!unsigned(input.logIndex,256))throw Error('Invalid gas deposit log index');
 const expected=BigInt(p.expectedDepositBeforeWei)+BigInt(p.depositWei);
 const scope=await observe(input,p,(input.clock??Date.now)()),{runtime}=scope;
 const [a,b]=await Promise.all([input.first,input.second].map(async r=>{
  const receipt=await finalizedReceipt(r,p.chainId,transactionHash);
  const tx=chainObject(await r.request('eth_getTransactionByHash',[transactionHash]));
  if(chainHash(tx.hash)!==transactionHash||chainHash(tx.blockHash)!==receipt.blockHash||
     chainQuantity(tx.blockNumber)!==BigInt(receipt.blockNumber)||chainQuantity(tx.chainId)!==8453n||
     chainAddress(receipt.receipt.from)!==p.sender||chainAddress(receipt.receipt.to)!==p.paymaster||
     chainAddress(tx.from)!==p.sender||chainAddress(tx.to)!==p.paymaster||
     tx.input!==selector||chainQuantity(tx.value)!==BigInt(p.depositWei)||chainQuantity(tx.nonce)!==BigInt(p.senderNonce)||
     tx.type!=='0x2'||!Array.isArray(tx.accessList)||tx.accessList.length!==0||
     chainQuantity(tx.gas)!==BigInt(p.gasLimit)||chainQuantity(tx.maxFeePerGas)!==BigInt(p.maxFeePerGasWei)||
     chainQuantity(tx.maxPriorityFeePerGas)!==BigInt(p.maxPriorityFeePerGasWei))
   throw Error('Finalized transaction does not match the exact funding approval');
  const log=finalizedLog(receipt,transactionHash,input.logIndex);
  if(chainAddress(log.address)!==entry||!Array.isArray(log.topics)||log.topics.length!==2||
     log.topics[0]!==deposited||log.topics[1]!=='0x'+word(p.paymaster)||log.data!=='0x'+word(expected))
   throw Error('Finalized EntryPoint deposit does not match the approved cumulative funding');
  const block=chainObject(await r.request('eth_getBlockByNumber',['0x'+BigInt(receipt.blockNumber).toString(16),false]));
  const time=chainQuantity(block.timestamp)*1000n;
  if(chainHash(block.hash)!==receipt.blockHash||chainQuantity(block.number)!==BigInt(receipt.blockNumber)||
    time<BigInt(p.issuedAt)||time>=BigInt(p.expiresAt)||BigInt(runtime.blockNumber)<BigInt(receipt.blockNumber)||
    BigInt(runtime.blockNumber)===BigInt(receipt.blockNumber)&&runtime.blockHash!==receipt.blockHash||
    scope.rotation&&BigInt(receipt.blockNumber)<=BigInt(scope.rotation.blockNumber))
   throw Error('Finalized gas deposit is outside the authorized time or checkpoint');
  const used=chainQuantity(receipt.receipt.gasUsed),price=chainQuantity(receipt.receipt.effectiveGasPrice),
   l1=chainQuantity(receipt.receipt.l1Fee);
  const op=await r.request('eth_call',[{to:baseFeeOracle,data:'0x275aedd2'+word(used)},{blockHash:receipt.blockHash,requireCanonical:true}]);
  if(!is(op,/^0x[0-9a-f]{64}(?![\s\S])/))throw Error('Finalized Base operator fee is unavailable');
  const operator=BigInt(op),networkFee=used*price+l1+operator;
  if(used===0n||price===0n||used>BigInt(p.gasLimit)||price>BigInt(p.maxFeePerGasWei)||
     receipt.receipt.operatorFee!==undefined&&chainQuantity(receipt.receipt.operatorFee)!==operator||
     networkFee>BigInt(p.maximumNetworkFeeWei))throw Error('Finalized Base network fee differs from the approved cap');
  return {blockHash:receipt.blockHash,blockNumber:receipt.blockNumber,includedAtMs:String(time),
   networkFees:{executionWei:String(used*price),l1Wei:String(l1),operatorWei:String(operator),totalWei:String(networkFee)}};
 }));
 if(!a||!b||JSON.stringify(a)!==JSON.stringify(b))throw Error('Funding outcome providers disagree');
 // The receipt proves funding at inclusion. Later governance configuration must
 // not invalidate the exact historical deposit or change its accounting digest.
 const rotationGasOpening=await verifyPausedRotationGasState(input,p,scope,String(expected),{
  blockNumber:a.blockNumber,blockHash:a.blockHash,blockTimestamp:String(BigInt(a.includedAtMs)/1000n),
 });
 let fixedGasOpening;
 if(!scope.rotation&&p.expectedDepositBeforeWei==='0'){
  const pin={blockHash:a.blockHash,requireCanonical:true},historicalDeposit='0x'+word(expected);
  const contracts=runtime.contracts.filter(c=>[scope.controller,scope.authority,p.paymaster,entry].includes(c.address));
  await Promise.all([input.first,input.second].map(async reader=>{
   const call=(to:string,data:string)=>reader.request('eth_call',[{to,data},pin]);
   const [commitment,opening,paymasterEnabled,owner,point,deposit,viaPaymaster]=await Promise.all([
    call(scope.controller,'0x3c2b3f54'),call(scope.controller,'0x37935e27'),call(p.paymaster,'0xc7dee18f'),
    call(p.paymaster,'0x8da5cb5b'),call(p.paymaster,'0xb0d691fe'),
    call(entry,'0x70a08231'+word(p.paymaster)),call(p.paymaster,'0xc399ec88'),
   ]);
   if([commitment,opening,paymasterEnabled].some(value=>value!=='0x'+word(0n))||owner!=='0x'+word(scope.authority)||
      point!=='0x'+word(entry)||deposit!==historicalDeposit||viaPaymaster!==deposit)
    throw Error('Fixed-master company deposit requires the historical inactive controller and paused paymaster');
   await Promise.all(contracts.map(async contract=>{
    const code=await reader.request('eth_getCode',[contract.address,pin]);
    if(typeof code!=='string'||code.length>49_154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
       sha(Buffer.from(code.slice(2),'hex'))!==contract.runtimeSha256)throw Error('Funding block runtime differs from the approved deployment');
   }));
  }));
  fixedGasOpening={controller:scope.controller,checkpoint:{blockNumber:a.blockNumber,blockHash:a.blockHash},
   controllerInactive:true as const,paymasterPaused:true as const};
 }
 return {status:'FINALIZED_BASE_COMPANY_GAS_DEPOSIT_OBSERVED' as const,authorizationId:p.authorizationId,authorizationDigest,
  transactionHash,logIndex:input.logIndex,paymaster:p.paymaster,depositWei:p.depositWei,entryPointDepositWei:String(expected),
  ...a,...(rotationGasOpening?{rotationGasOpening}:{}),...(fixedGasOpening?{fixedGasOpening}:{}),ledgerPosted:false,financialExecutionEnabled:false};
}
