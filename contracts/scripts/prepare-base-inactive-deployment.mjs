import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {getCreateAddress,Interface,keccak256} from 'ethers';
import solc from 'solc';
import {compileAutonomousContracts} from './compile-autonomous.mjs';
import {compileContracts} from './compile.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const zeroHash='0x'+'0'.repeat(64);
const zeroAddress='0x'+'0'.repeat(40);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(value);
const hash=value=>typeof value==='string'&&value!==zeroHash&&/^0x[0-9a-f]{64}(?![\s\S])/.test(value);
const address=value=>typeof value==='string'&&value!==zeroAddress&&/^0x[0-9a-f]{40}(?![\s\S])/.test(value);
const natural=(value,max,min=0n)=>typeof value==='string'&&/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(value)&&
 BigInt(value)>=min&&BigInt(value)<=max;
const roles=value=>Array.isArray(value)&&value.length>0&&value.length<=8&&
 value.every((v,i)=>address(v)&&(i===0||value[i-1]<v));
const create=(from,nonce)=>getCreateAddress({from,nonce}).toLowerCase();
const deployCount=7n;
const max48=(1n<<48n)-1n;

function readConfiguration(bytes,expectedDigest){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>16_384||!digest(expectedDigest)||sha(bytes)!==expectedDigest)
  throw Error('Deployment configuration does not match its independently supplied SHA-256');
 const c=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 const failure=()=>Error('Invalid exact inactive Base deployment configuration');
 if(!exact(c,['schemaVersion','chainId','releaseDigest','sender','startingNonce','companyFeeRecipient','governance','oracle',
  'admissionSeconds','entryPointCodeHash'])||c.schemaVersion!==1||c.chainId!=='8453'||!digest(c.releaseDigest)||
  !address(c.sender)||!address(c.companyFeeRecipient)||c.sender===c.companyFeeRecipient||
  !natural(c.startingNonce,(1n<<64n)-2n-deployCount)||!natural(c.admissionSeconds,300n,1n)||!hash(c.entryPointCodeHash))throw failure();
 const {governance:g,oracle:o}=c;
 if(!exact(g,['delaySeconds','proposers','executors'])||!natural(g.delaySeconds,max48,1n)||!roles(g.proposers)||!roles(g.executors))
  throw failure();
 const chronicle=exact(o,['sequencer','recoverySeconds','chronicle','streams']);
 if((!chronicle&&!exact(o,['sequencer','recoverySeconds','pyth','streams']))||!address(o.sequencer)||!natural(o.recoverySeconds,max48,1n)||
  !exact(o.streams,['verifier','feedId','precision'])||!address(o.streams.verifier)||!hash(o.streams.feedId)||
  !['0003','1003'].includes(o.streams.feedId.slice(2,6))||!['8','18'].includes(o.streams.precision))throw failure();
 const price=o[chronicle?'chronicle':'pyth'];
 if(!exact(price,['source','feedId','precision',chronicle?'sourceCodeHash':'confidencePpm'])||
  !address(price.source)||!hash(price.feedId)||!natural(price.precision,18n)||
  (chronicle?!hash(price.sourceCodeHash):!natural(price.confidencePpm,1_000_000n,1n)))throw failure();
 const external=[c.sender,c.companyFeeRecipient,master,entryPoint,o.sequencer,price.source,o.streams.verifier];
 if(new Set(external).size!==external.length||
   [...g.proposers,...g.executors].some(member=>external.includes(member)))throw failure();
 return {c,chronicle,price,forbidden:new Set([...external,...g.proposers,...g.executors])};
}

/** Exact nonce/address and compiler handoff, not a complete or authorized transaction. */
export function prepareInactiveBaseDeployment(bytes,expectedDigest,loadArtifacts=()=>{
 return {...compileAutonomousContracts(),...compileContracts(false,undefined,true)};
}){
 const {c,chronicle,price,forbidden}=readConfiguration(bytes,expectedDigest);
 const compiled=loadArtifacts();
 const steps=[];
 const predicted=new Set();
 const track=address=>{
  if(forbidden.has(address)||predicted.has(address))throw Error('Predicted creation address overlaps the pinned deployment scope');
  predicted.add(address);
  return address;
 };
 const deploy=(role,contract,args,file=contract)=>{
  const source='src/'+file+'.sol',artifact=compiled[source]?.[contract];
  if(!artifact)throw Error('Missing pinned compiler output: '+contract);
  const code=artifact.evm.bytecode.object,template=artifact.evm.deployedBytecode.object;
  const data='0x'+code+new Interface(artifact.abi).encodeDeploy(args).slice(2);
  if((data.length-2)/2>49_152||!code||!template)throw Error('Invalid bounded constructor payload');
  const nonce=BigInt(c.startingNonce)+BigInt(steps.length);
  const address=track(create(c.sender,nonce));
  steps.push({role,contract,source,chainId:'8453',sender:c.sender,nonce:String(nonce),
   to:null,value:'0',predictedAddress:address,creationSha256:sha(Buffer.from(code,'hex')),
   runtimeTemplateSha256:sha(Buffer.from(template,'hex')),initCodeHash:keccak256(data),data});
  return address;
 };
 const {governance:g,oracle:o}=c;
 const authority=deploy('launch-authority','ORIOBaseLaunchTimelock',[g.delaySeconds,g.proposers,g.executors]);
 const firstAdapter=chronicle?
  deploy('chronicle-source-adapter','ORIOChroniclePriceFeed',[price.source,price.sourceCodeHash,price.feedId,price.precision]):
  deploy('pyth-source-adapter','ORIOPythCorePriceFeed',[price.source,price.feedId,price.precision,price.confidencePpm]);
 const streams=deploy('streams-source-adapter','ORIOChainlinkStreamsPriceFeed',[o.streams.verifier,o.streams.feedId,o.streams.precision]);
 const first=deploy('price-feed-first','ORIOBaseSequencerPriceFeed',[firstAdapter,o.sequencer,o.recoverySeconds]);
 const second=deploy('price-feed-second','ORIOBaseSequencerPriceFeed',[streams,o.sequencer,o.recoverySeconds]);
 const controller=deploy('controller','ORIOBaseLaunchController',[first,second,c.companyFeeRecipient,c.admissionSeconds,authority]);
 const children=Object.fromEntries(['reserve-oracle','currency','settlement-locks','reserve-vault','withdrawal-claims']
  .map((role,index)=>[role,track(create(controller,BigInt(index+1)))]));
 const paymaster=deploy('paymaster','ORIOBaseTreasuryPaymaster',[c.entryPointCodeHash,authority],'ORIOBaseGasContracts');
 const factory=compiled['src/ORIOBaseGasContracts.sol']?.ORIOBaseRecoverableGasAccountFactory?.evm;
 if(!factory?.bytecode.object||!factory?.deployedBytecode.object)throw Error('Missing pinned factory compiler output');
 return {status:'UNSIGNED_INACTIVE_BASE_DEPLOYMENT_HANDOFF',schemaVersion:1,chainId:'8453',compiler:solc.version(),
  releaseDigest:c.releaseDigest,configurationSha256:expectedDigest,master,entryPoint,entryPointCodeHash:c.entryPointCodeHash,
  externalDependencies:{sequencer:o.sequencer,[chronicle?'chronicle-source':'pyth-source']:price.source,'streams-verifier':o.streams.verifier},
  oracleParameters:{...(chronicle?{chronicleFeedId:price.feedId,chroniclePrecision:price.precision,chronicleSourceCodeHash:price.sourceCodeHash}:
   {pythFeedId:price.feedId,pythPrecision:price.precision,pythConfidencePpm:price.confidencePpm}),
   streamsFeedId:o.streams.feedId,streamsPrecision:o.streams.precision,sequencerRecoverySeconds:o.recoverySeconds},
  governance:{authority,delaySeconds:g.delaySeconds,minimumDelayFloorSeconds:g.delaySeconds,proposers:g.proposers,
   executors:g.executors,cancellers:g.proposers},children,steps,
  deferredWalletFactory:{paymaster,requiresFinalizedPaymasterRuntimeHash:true,
   creationSha256:sha(Buffer.from(factory.bytecode.object,'hex')),
   runtimeTemplateSha256:sha(Buffer.from(factory.deployedBytecode.object,'hex'))},
  nonceAndExternalDependenciesVerified:false,authorizationVerified:false,financialExecutionEnabled:false,submitted:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [input,expectedDigest,output]=process.argv.slice(2);
 if(process.argv.length!==5||!output?.endsWith('.json'))throw Error('Provide configuration, independently pinned SHA-256 and a new private JSON path');
 const plan=prepareInactiveBaseDeployment(await readFile(input),expectedDigest);
 await writeFile(output,JSON.stringify(plan,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log('Wrote seven unsigned inactive constructor payloads; no network requests or transactions');
}
