import {createHash} from 'node:crypto';
import {getCreate2Address,id,keccak256} from 'ethers';
import {chainAddress,chainObject} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const zeroAddress='0x'+'0'.repeat(40),zeroHash='0x'+'0'.repeat(64);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x)&&x!=='0'.repeat(64);
const word=x=>BigInt(x).toString(16).padStart(64,'0');
const selector=sig=>id(sig).slice(0,10);
const exact=(value,fields)=>Object.keys(value).length===fields.length&&fields.every(k=>Object.hasOwn(value,k));
const address=x=>typeof x==='string'&&/^0x[0-9a-f]{40}(?![\s\S])/.test(x)&&x!==zeroAddress;
const hash=x=>typeof x==='string'&&/^0x[0-9a-f]{64}(?![\s\S])/.test(x);
const quantity=x=>typeof x==='string'&&/^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(x);

export function readBaseWalletRecoveryEnrollment(input){
 const {enrollmentBytes,expectedEnrollmentDigest}=input;
 if(!Buffer.isBuffer(enrollmentBytes)||!enrollmentBytes.length||enrollmentBytes.length>8192||
  !digest(expectedEnrollmentDigest)||sha(enrollmentBytes)!==expectedEnrollmentDigest)
  throw Error('Wallet enrollment is not independently pinned');
 const e=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(enrollmentBytes)));
 if(!exact(e,['schemaVersion','chainId','account','contractSetDigest','walletRuntimeSha256','initCodeHash','salt',
  'guardians','threshold','delaySeconds'])||e.schemaVersion!==1||e.chainId!=='8453'||!address(e.account)||
  !digest(e.walletRuntimeSha256)||!digest(e.contractSetDigest)||!hash(e.salt)||!hash(e.initCodeHash)||e.initCodeHash===zeroHash||
  !Array.isArray(e.guardians)||e.guardians.length<2||e.guardians.length>5||
  e.guardians.some((g,i)=>!address(g)||g===e.account||i>0&&e.guardians[i-1]>=g)||
  !quantity(e.threshold)||BigInt(e.threshold)<2n||BigInt(e.threshold)>BigInt(e.guardians.length)||
  !quantity(e.delaySeconds)||BigInt(e.delaySeconds)<172800n||BigInt(e.delaySeconds)>2_592_000n)
  throw Error('Invalid exact Base wallet enrollment record');
 return e;
}

/** Trusted server-side readback only. The independently retained enrollment
 * must describe the reviewed factory creation, not a web client assertion. */
export async function observeBaseWalletRecovery(input){
 const e=readBaseWalletRecoveryEnrollment(input),now=input.nowSeconds??Math.floor(Date.now()/1000);
 const {first,second}=input;
 const r=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:e.contractSetDigest},
  input.runtimeManifest,first,second,now);
 const roles=new Map(r.contracts.map(c=>[c.role,c]));
 const factory=roles.get('wallet-factory')?.address,paymaster=roles.get('paymaster')?.address;
 if(!factory||!paymaster||roles.get('entry-point')?.address!==entryPoint||
  r.contracts.some(c=>c.address===e.account)||getCreate2Address(factory,e.salt,e.initCodeHash).toLowerCase()!==e.account)
  throw Error('Wallet is not bound to the pinned Base factory and enrollment');
 const pin={blockHash:r.blockHash,requireCanonical:true};
 const epoch=BigInt(r.blockTimestamp);
 const results=await Promise.allSettled([first,second].map(async source=>{
  const code=async (to,want)=>{
   const value=await source.request('eth_getCode',[to,pin]);
   if(typeof value!=='string'||value.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(value)||
     sha(Buffer.from(value.slice(2),'hex'))!==want)throw Error('Pinned wallet or gas runtime code changed');
   return keccak256(value);
  };
  await code(e.account,e.walletRuntimeSha256);
  const pointHash=await code(entryPoint,roles.get('entry-point').runtimeSha256);
  const pmHash=await code(paymaster,roles.get('paymaster').runtimeSha256);
  const read=async (to,sig,words=1,arg='')=>{
   const value=await source.request('eth_call',[{to,data:selector(sig)+arg},pin]);
   if(typeof value!=='string'||!new RegExp('^0x[0-9a-f]{'+(64*words)+'}(?![\\s\\S])').test(value))
    throw Error('Malformed finalized wallet recovery response');
   return Array.from({length:words},(_,i)=>'0x'+value.slice(2+64*i,66+64*i));
  };
  const bindings=[[factory,'entryPoint()',entryPoint],[factory,'paymaster()',paymaster],
   [factory,'entryPointCodeHash()',pointHash],[factory,'paymasterCodeHash()',pmHash],
   [e.account,'entryPoint()',entryPoint],[e.account,'paymaster()',paymaster],
   [e.account,'threshold()',e.threshold],[e.account,'recoveryDelay()',e.delaySeconds]];
  for(const [target,sig,expected] of bindings)
   if((await read(target,sig))[0]!=='0x'+word(expected))throw Error('Wallet recovery binding changed: '+sig);
  for(const guardian of e.guardians)
   if(BigInt((await read(e.account,'guardians(address)',1,word(guardian)))[0])!==1n)
    throw Error('A pinned guardian is not enrolled in the deployed wallet');
  const unpackAddress=value=>{
   if(!/^0x0{24}[0-9a-f]{40}(?![\s\S])/.test(value))throw Error('Malformed wallet owner address');
   return chainAddress('0x'+value.slice(26));
  };
  const owner=unpackAddress((await read(e.account,'owner()'))[0]);
  const ownerRevision=BigInt((await read(e.account,'ownerRevision()'))[0]);
  const recoveryNonce=BigInt((await read(e.account,'recoveryNonce()'))[0]);
  const relayGuardVersion=BigInt((await read(e.account,'RECOVERY_RELAY_GUARD_VERSION()'))[0]);
  if(relayGuardVersion!==1n)throw Error('Wallet does not support the guarded recovery relay');
  const [next,time,authorization]=await read(e.account,'pendingRecovery()',3);
  const nextOwner=unpackAddress(next),readyAt=BigInt(time);
  const frozen=nextOwner!==zeroAddress;
  if(owner===zeroAddress||owner===e.account||ownerRevision>recoveryNonce||readyAt>=1n<<48n||
   ((!frozen)&&(readyAt!==0n||authorization!==zeroHash))||
   (frozen&&(nextOwner===owner||nextOwner===e.account||readyAt===0n||authorization===zeroHash||recoveryNonce<=ownerRevision)))
   throw Error('Inconsistent finalized wallet recovery state');
  for(const candidate of frozen?[owner,nextOwner]:[owner])
   if(BigInt((await read(e.account,'guardians(address)',1,word(candidate)))[0])!==0n)
    throw Error('Owner or replacement is not distinct from the wallet guardians');
  let replacementHasCode=null;
  if(frozen){
   const code=await source.request('eth_getCode',[nextOwner,pin]);
   if(typeof code!=='string'||code.length>49154||!/^0x(?:[0-9a-f]{2})*(?![\s\S])/.test(code))
    throw Error('Malformed replacement owner runtime response');
   replacementHasCode=code!=='0x';
  }
  return {owner,ownerRevision:String(ownerRevision),recoveryNonce:String(recoveryNonce),relayGuardVersion:'1',
   state:!frozen?'NO_PENDING_RECOVERY':readyAt<=epoch?'READY_AT_CHECKPOINT':'WAITING_DELAY',
   oldOwnerExecutionFrozen:frozen,pending:frozen?{nextOwner,readyAt:String(readyAt),authorization,replacementHasCode}:null};
 }));
 const [a,b]=results.map(result=>{
  if(result.status==='rejected')throw result.reason;
  return result.value;
 });
 if(JSON.stringify(a)!==JSON.stringify(b))throw Error('Finalized wallet recovery providers disagree');
 if(input.nowSeconds===undefined&&BigInt(Math.floor(Date.now()/1000))-epoch>3600n)
  throw Error('Wallet recovery observation expired before completion');
 return {status:'FINALIZED_BASE_WALLET_RECOVERY_OBSERVED',chainId:'8453',account:e.account,
  enrollmentSha256:input.expectedEnrollmentDigest,contractSetDigest:e.contractSetDigest,
  checkpoint:{blockNumber:r.blockNumber,blockHash:r.blockHash,timestamp:r.blockTimestamp},...a,
  gasRelayerQualified:false,submitted:false,financialExecutionEnabled:false};
}
