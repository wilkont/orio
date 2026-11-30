import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {getCreateAddress,Interface,keccak256} from 'ethers';
import solc from 'solc';
import {compileAutonomousContracts} from './compile-autonomous.mjs';
import {boundedFile} from './prepare-base-wallet-factory.mjs';

const master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',limit=16_384;
const sha=value=>createHash('sha256').update(value).digest('hex');
const digest=value=>typeof value==='string'&&/^(?!0{64})[0-9a-f]{64}(?![\s\S])/.test(value);
const address=value=>typeof value==='string'&&/^0x(?!0{40})[0-9a-f]{40}(?![\s\S])/.test(value);
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const uint=(value,bits,min=0n,max=(1n<<BigInt(bits))-1n)=>typeof value==='string'&&
 /^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value)&&BigInt(value)>=min&&BigInt(value)<=max;
const create=(from,nonce)=>getCreateAddress({from,nonce}).toLowerCase();

function configuration(bytes,pin){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>limit||!digest(pin)||sha(bytes)!==pin)
  throw Error('Rotation configuration does not match its independently supplied SHA-256');
 let c;
 try{c=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw Error('Invalid rotation configuration JSON');}
 const failure=()=>Error('Invalid exact inactive Base rotation configuration');
 const sources=value=>Array.isArray(value)&&value.length===2&&value.every(address);
 if(!exact(c,['schemaVersion','chainId','releaseDigest','externalContractSetDigest','deployer','deployerNonce',
  'companyRecipient','launchAuthority','initialSources','admissionSeconds','replacement'])||c.schemaVersion!==1||c.chainId!=='8453'||
  !digest(c.releaseDigest)||!digest(c.externalContractSetDigest)||![c.deployer,c.companyRecipient,c.launchAuthority].every(address)||
  !uint(c.deployerNonce,64,0n,(1n<<64n)-2n)||!uint(c.admissionSeconds,48,1n,300n)||!sources(c.initialSources))throw failure();
 const r=c.replacement;
 if(!exact(r,['asset','sources','maker','numerator','denominator','maximumInput','deadline','maximumLossBps'])||
  ![r.asset,r.maker].every(address)||!sources(r.sources)||![r.numerator,r.denominator,r.maximumInput].every(n=>uint(n,256,1n))||
  !uint(r.deadline,48,1n)||!uint(r.maximumLossBps,16,0n,10_000n))throw failure();
 const fixed=[master,r.asset,r.maker,c.companyRecipient,c.launchAuthority,...c.initialSources,...r.sources];
 if(new Set(fixed).size!==fixed.length)throw failure();
 return {c,r,fixed};
}

function claimBook(artifacts,controller,asset,nonce){
 const claim=artifacts['src/ORIOWithdrawalClaims.sol']?.ORIOWithdrawalClaims;
 const template=claim?.evm?.deployedBytecode?.object,slots=claim?.immutableSlotsByName;
 if(typeof template!=='string'||!/^(?:[0-9a-f]{2})+(?![\s\S])/.test(template)||!exact(slots,['asset','controller']))
  throw Error('Missing exact compiled claim book layout');
 const runtime=Buffer.from(template,'hex'),occupied=new Set();
 for(const [name,value] of Object.entries({asset,controller})){
  if(!Array.isArray(slots[name])||!slots[name].length)throw Error('Missing claim book immutable slots');
  for(const {start,length} of slots[name]){
   if(!Number.isSafeInteger(start)||start<0||length!==32||start+length>runtime.length)
    throw Error('Invalid claim book immutable slot');
   for(let i=start;i<start+length;i++){
    if(occupied.has(i)||runtime[i]!==0)throw Error('Overlapping or nonzero claim book template slot');
    occupied.add(i);
   }
   Buffer.from(value.slice(2).padStart(64,'0'),'hex').copy(runtime,start);
  }
 }
 return {address:create(controller,nonce),runtimeSha256:sha(runtime)};
}

/** Offline only. This does not verify the nonce, external contracts, balances or authorization. */
export function prepareBaseRotationController(bytes,pin,loadArtifacts=()=>compileAutonomousContracts(false,true)){
 const {c,r,fixed}=configuration(bytes,pin),artifacts=loadArtifacts();
 const artifact=artifacts['src/ORIOBaseRotationController.sol']?.ORIOBaseRotationController;
 if(!artifact)throw Error('Missing compiled rotation controller');
 const controller=create(c.deployer,BigInt(c.deployerNonce)),roles=['originalOracle','currency','locks','reserveVault',
  'originalClaims','replacementOracle','replacementRoute','futureReplacementClaims'];
 const children=Object.fromEntries(roles.map((role,index)=>[role,create(controller,index+1)]));
 const all=[controller,...Object.values(children)];
 if(new Set(all).size!==all.length||all.some(item=>fixed.includes(item)||item===c.deployer))
  throw Error('Predicted rotation address overlaps the pinned deployment scope');
 const args=[...c.initialSources,c.companyRecipient,c.admissionSeconds,c.launchAuthority,
  [r.asset,...r.sources,r.maker,r.numerator,r.denominator,r.maximumInput,r.deadline,r.maximumLossBps]];
 const initCode='0x'+artifact.evm.bytecode.object+new Interface(artifact.abi).encodeDeploy(args).slice(2);
 if(!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(initCode)||(initCode.length-2)/2>49_152)
  throw Error('Invalid or oversized compiled rotation init code');
 const runtimeTemplate=Buffer.from(artifact.evm.deployedBytecode.object,'hex');
 const slots=Object.fromEntries(Object.entries(artifact.immutableSlotsByName).map(([name,values])=>[name,values.map(({start,length})=>{
  if(length!==32||!Number.isSafeInteger(start)||start<0||start+length>runtimeTemplate.length||
     runtimeTemplate.subarray(start,start+length).some(byte=>byte!==0))throw Error('Invalid compiler rotation immutable slot');
  return start;
 })]));
 return {schemaVersion:1,status:'UNSIGNED_BASE_ROTATION_CONTROLLER_HANDOFF',chainId:c.chainId,
  configurationSha256:pin,releaseDigest:c.releaseDigest,externalContractSetDigest:c.externalContractSetDigest,
  compiler:solc.version(),deployer:c.deployer,nonce:c.deployerNonce,valueWei:'0',controller,children,
  companyRecipient:c.companyRecipient,launchAuthority:c.launchAuthority,initialSources:c.initialSources,
  admissionSeconds:c.admissionSeconds,replacement:r,
  controllerRuntime:{byteLength:runtimeTemplate.length,templateSha256:sha(runtimeTemplate),slots},
  originalClaims:claimBook(artifacts,controller,master,5),newClaims:claimBook(artifacts,controller,r.asset,8),
  initCodeKeccak256:keccak256(initCode),initCode,signed:false,submitted:false,financialExecutionEnabled:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [input,pin,output]=process.argv.slice(2);
  if(process.argv.length!==5)throw Error('Expected configuration path, SHA-256 and new private output path');
  const handoff=prepareBaseRotationController(await boundedFile(input,limit),pin);
  await writeFile(output,JSON.stringify(handoff,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Unsigned Base rotation controller handoff written; no transaction submitted.');
 }catch(error){
  console.error('Rotation handoff not written: '+(error.code?'input/output error':error.message));
  process.exitCode=1;
 }
}
