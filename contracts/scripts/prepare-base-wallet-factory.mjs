import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {getCreateAddress,Interface,keccak256} from 'ethers';
import {compileContracts} from './compile.mjs';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedReceipt} from '../../services/control-foundation/src/chain-evidence.ts';
import {HttpsBaseTreasuryReader,parseRpcHeaders} from '../../services/control-foundation/src/chain-rpc.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const isDigest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x);
const zero='0x'+'0'.repeat(64);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const roles=['launch-authority','pyth-source-adapter','streams-source-adapter','price-feed-first','price-feed-second','controller','paymaster'];
const children=['reserve-oracle','currency','settlement-locks','reserve-vault','withdrawal-claims'];
const addressWord=address=>'0x'+address.slice(2).padStart(64,'0');
const codeHash=code=>sha(Buffer.from(code.slice(2),'hex'));
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const creation=(sender,nonce)=>getCreateAddress({from:sender,nonce}).toLowerCase();

export function readBaseDeploymentScope(planBytes,expectedPlanDigest){
 if(!Buffer.isBuffer(planBytes)||!planBytes.length||planBytes.length>1_048_576||
  !isDigest(expectedPlanDigest)||sha(planBytes)!==expectedPlanDigest)throw Error('Untrusted inactive deployment handoff');
 const p=chainObject(decode(planBytes)),steps=p.steps;
 if(p.schemaVersion!==1||p.chainId!=='8453'||p.status!=='UNSIGNED_INACTIVE_BASE_DEPLOYMENT_HANDOFF'||
  p.submitted!==false||p.authorizationVerified!==false||p.financialExecutionEnabled!==false||
  p.entryPoint!==entryPoint||!isDigest(p.releaseDigest)||chainHash(p.entryPointCodeHash)!==p.entryPointCodeHash||
  p.entryPointCodeHash===zero||!Array.isArray(steps)||steps.length!==roles.length)
  throw Error('Invalid inactive deployment scope');
 const chronicle=steps[1]?.role==='chronicle-source-adapter';
 const firstAdapterRole=chronicle?'chronicle-source-adapter':'pyth-source-adapter';
 const firstSourceRole=chronicle?'chronicle-source':'pyth-source';
 if(chronicle&&steps[1].contract!=='ORIOChroniclePriceFeed')throw Error('Invalid Chronicle creation artifact');
 const sender=chainAddress(steps[0].sender),start=steps[0].nonce;
 if(sender==='0x'+'0'.repeat(40)||typeof start!=='string'||!/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(start)||
  BigInt(start)>=(1n<<64n)-BigInt(roles.length)-1n)throw Error('Invalid factory sender nonce');
 const expected=new Map([['entry-point',entryPoint]]);
 for(const [index,step] of steps.entries()){
  const n=BigInt(start)+BigInt(index);
  if(step.role!==(index===1?firstAdapterRole:roles[index])||step.chainId!=='8453'||step.sender!==sender||step.nonce!==String(n)||
   step.to!==null||step.value!=='0'||step.predictedAddress!==creation(sender,n)||
   typeof step.data!=='string'||step.data.length>98_306||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(step.data)||
   keccak256(step.data)!==step.initCodeHash)throw Error('Invalid exact original creation payload');
  expected.set(step.role,step.predictedAddress);
 }
 const childBindings=chainObject(p.children);
 for(const [index,child] of children.entries()){
  const target=creation(expected.get('controller'),BigInt(index+1));
  if(childBindings[child]!==target)throw Error('Invalid exact original controller child');
  expected.set(child,target);
 }
 const deferred=chainObject(p.deferredWalletFactory);
 if(deferred.paymaster!==expected.get('paymaster')||deferred.requiresFinalizedPaymasterRuntimeHash!==true||
  !isDigest(deferred.creationSha256)||!isDigest(deferred.runtimeTemplateSha256))
  throw Error('Original handoff did not pin the deferred factory artifact');
 return {p,steps,sender,expected,chronicle,firstAdapterRole,firstSourceRole,startingNonce:BigInt(start),nonce:BigInt(start)+BigInt(roles.length)};
}

export function verifyDeploymentTransactionHashes(transactionHashes){
 if(!Array.isArray(transactionHashes)||transactionHashes.length!==roles.length||
  transactionHashes.some(h=>chainHash(h)!==h||h===zero)||new Set(transactionHashes).size!==roles.length)
  throw Error('Invalid exact creation transaction scope');
}

export async function readExactBaseCreation(reader,step,hash,sender){
 const seen=await finalizedReceipt(reader,'8453',hash),{receipt}=seen;
 if(chainAddress(receipt.from)!==sender||receipt.to!==null||chainAddress(receipt.contractAddress)!==step.predictedAddress)
  throw Error('Creation receipt does not match the planned deployment');
 const tx=chainObject(await reader.request('eth_getTransactionByHash',[hash]));
 const txIndex=chainQuantity(tx.transactionIndex);
 if(chainHash(tx.hash)!==hash||chainHash(tx.blockHash)!==seen.blockHash||chainQuantity(tx.blockNumber)!==BigInt(seen.blockNumber)||
  chainQuantity(receipt.transactionIndex)!==txIndex||tx.to!==null||chainAddress(tx.from)!==sender||
  chainQuantity(tx.nonce)!==BigInt(step.nonce)||chainQuantity(tx.value)!==0n||tx.input!==step.data)
  throw Error('Finalized transaction differs from exact planned creation');
 const proof={role:step.role,hash,address:step.predictedAddress,blockNumber:seen.blockNumber,blockHash:seen.blockHash,
  transactionIndex:String(txIndex)};
 return {tx,receipt,proof};
}

export function checkBaseCreationOrder(previous,current){
 if(previous&&(BigInt(current.blockNumber)<BigInt(previous.blockNumber)||
  current.blockNumber===previous.blockNumber&&(current.blockHash!==previous.blockHash||
   BigInt(current.transactionIndex)<=BigInt(previous.transactionIndex))))throw Error('Finalized creations are out of order');
}

/** Read-only verification and unsigned factory creation; no signing or fee authorization. */
export async function prepareBaseWalletFactory(input,loadArtifacts=()=>compileContracts(false,undefined,true)){
 verifyDeploymentTransactionHashes(input.transactionHashes);
 const {p,steps,sender,expected,nonce}=readBaseDeploymentScope(input.planBytes,input.expectedPlanDigest);
 const now=input.nowSeconds??Math.floor(Date.now()/1000),{first,second}=input;
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:input.contractSetDigest},
  input.runtimeManifest,first,second,now);
 const byRole=new Map(runtime.contracts.map(a=>[a.role,a]));
 for(const [role,address] of expected)if(byRole.get(role)?.address!==address)throw Error('Runtime manifest differs from exact deployment: '+role);
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const paymaster=expected.get('paymaster'),authority=expected.get('launch-authority'),controller=expected.get('controller');
 const candidate=creation(sender,nonce);
 if(runtime.contracts.some(x=>x.address===candidate))throw Error('Factory address is already in the runtime manifest');
 const outcomes=await Promise.all([first,second].map(async reader=>{
  const receipts=[];
  for(const [index,step] of steps.entries()){
   const {proof}=await readExactBaseCreation(reader,step,input.transactionHashes[index],sender);
   if(BigInt(proof.blockNumber)>BigInt(runtime.blockNumber)||
    proof.blockNumber===runtime.blockNumber&&proof.blockHash!==runtime.blockHash)
    throw Error('Creation receipt is beyond the common runtime checkpoint');
   checkBaseCreationOrder(receipts.at(-1),proof);
   receipts.push(proof);
  }
  const call=(to,data)=>reader.request('eth_call',[{to,data},pin]);
  const [launch,controllerAuthority,enabled,revision,signer,owner,point,binding,deposit,entryDeposit,finalizedNonce,pendingNonce,
   addressNonce,senderCode,factoryCode,pmCode,entryCode]=await Promise.all([
   call(controller,'0x3c2b3f54'),call(controller,'0x4b178bd3'),call(paymaster,'0xc7dee18f'),call(paymaster,'0x7cc96380'),
   call(paymaster,'0x011a423c'),call(paymaster,'0x8da5cb5b'),call(paymaster,'0xb0d691fe'),call(paymaster,'0xbc98cdec'),
   call(paymaster,'0xc399ec88'),call(entryPoint,'0x70a08231'+addressWord(paymaster).slice(2)),
   reader.request('eth_getTransactionCount',[sender,pin]),reader.request('eth_getTransactionCount',[sender,'pending']),
   reader.request('eth_getTransactionCount',[candidate,pin]),
   reader.request('eth_getCode',[sender,pin]),reader.request('eth_getCode',[candidate,pin]),reader.request('eth_getCode',[paymaster,pin]),
   reader.request('eth_getCode',[entryPoint,pin]),
  ]);
  if([launch,enabled,revision,signer,deposit,entryDeposit].some(x=>x!==zero)||
   controllerAuthority!==addressWord(authority)||owner!==addressWord(authority)||point!==addressWord(entryPoint)||binding!==p.entryPointCodeHash)
   throw Error('Controller or paymaster is no longer in the expected inactive opening state');
  if(chainQuantity(finalizedNonce)!==nonce||chainQuantity(pendingNonce)!==nonce||chainQuantity(addressNonce)!==0n||
   senderCode!=='0x'||factoryCode!=='0x')
   throw Error('Factory sender nonce has changed or its creation address is occupied');
  if(typeof pmCode!=='string'||!/^(?:0x)(?:[0-9a-f]{2})+(?![\s\S])/.test(pmCode)||
   typeof entryCode!=='string'||!/^(?:0x)(?:[0-9a-f]{2})+(?![\s\S])/.test(entryCode)||
   codeHash(pmCode)!==byRole.get('paymaster').runtimeSha256||codeHash(entryCode)!==byRole.get('entry-point').runtimeSha256||
   keccak256(entryCode)!==p.entryPointCodeHash)throw Error('Finalized gas-runtime readback differs from the exact handoff');
  return {receipts,paymasterCodeHash:keccak256(pmCode)};
 }));
 if(JSON.stringify(outcomes[0])!==JSON.stringify(outcomes[1]))throw Error('Independent factory handoff evidence disagrees');
 const outcome=outcomes[0],artifact=loadArtifacts()['src/ORIOBaseGasContracts.sol'].ORIOBaseRecoverableGasAccountFactory;
 const factoryCreationSha256=sha(Buffer.from(artifact.evm.bytecode.object,'hex'));
 const factoryRuntimeTemplateSha256=sha(Buffer.from(artifact.evm.deployedBytecode.object,'hex'));
 if(factoryCreationSha256!==p.deferredWalletFactory.creationSha256||
  factoryRuntimeTemplateSha256!==p.deferredWalletFactory.runtimeTemplateSha256)
  throw Error('Factory compiler artifact differs from the original handoff');
 const data='0x'+artifact.evm.bytecode.object+new Interface(artifact.abi)
  .encodeDeploy([p.entryPointCodeHash,paymaster,outcome.paymasterCodeHash]).slice(2);
 if((data.length-2)/2>49_152)throw Error('Factory constructor payload exceeds deployment limit');
 const finalPending=await Promise.all([first,second].map(reader=>reader.request('eth_getTransactionCount',[sender,'pending'])));
 if(finalPending.some(value=>chainQuantity(value)!==nonce))throw Error('Factory sender nonce changed during preparation');
 if(input.nowSeconds===undefined&&BigInt(Math.floor(Date.now()/1000))-BigInt(runtime.blockTimestamp)>3600n)
  throw Error('Factory evidence expired before completion');
 return {status:'UNSIGNED_INACTIVE_BASE_WALLET_FACTORY_HANDOFF',schemaVersion:1,chainId:'8453',releaseDigest:p.releaseDigest,
  originalPlanSha256:input.expectedPlanDigest,contractSetDigest:input.contractSetDigest,
  checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash},verifiedCreations:outcome.receipts,
  paymaster,paymasterCodeHash:outcome.paymasterCodeHash,entryPointCodeHash:p.entryPointCodeHash,
  factoryCreationSha256,factoryRuntimeTemplateSha256,
  transaction:{sender,to:null,value:'0',nonce:String(nonce),predictedAddress:candidate,data,initCodeHash:keccak256(data)},
  deployed:false,authorized:false,signed:false,submitted:false,financialExecutionEnabled:false};
}

export async function boundedFile(path,limit){
 const fd=await open(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  const stat=await fd.stat();
  if(!stat.isFile()||stat.size<1||stat.size>limit)throw Error('Invalid bounded input file');
  const buffer=Buffer.alloc(stat.size+1);
  let offset=0;
  while(offset<buffer.length){
   const {bytesRead}=await fd.read(buffer,offset,buffer.length-offset,offset);
   if(!bytesRead)break;
   offset+=bytesRead;
  }
  if(offset!==stat.size)throw Error('Input file length changed');
  return buffer.subarray(0,offset);
 }finally{await fd.close();}
}

export function baseCreationRpcSource(slot,sender,transactionHashes,candidate){
   const endpoint=process.env['ORIO_RUNTIME_RPC_'+slot],sourceId=new URL(endpoint).hostname;
   const headers=parseRpcHeaders(process.env['ORIO_RUNTIME_RPC_'+slot+'_HEADERS']);
   const config={sourceId,endpoint,...(headers?{headers}:{})};
   const ordinary=new HttpsBaseTreasuryReader(config,{sender});
   const factory=candidate?new HttpsBaseTreasuryReader(config,{sender:candidate}):undefined;
   const scoped=new Map(transactionHashes.map(transactionHash=>[transactionHash,new HttpsBaseTreasuryReader(config,{sender,transactionHash})]));
   return {sourceId,request(method,params){
    if(method==='eth_getTransactionReceipt'||method==='eth_getTransactionByHash'){
     const reader=scoped.get(params[0]);
     if(!reader)throw Error('Transaction outside original handoff');
     return reader.request(method,params);
    }
    if(factory&&method==='eth_getTransactionCount'&&params[0]===candidate&&params[1]!=='pending')return factory.request(method,params);
    return ordinary.request(method,params);
   }};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [plan,expectedPlanDigest,manifest,contractSetDigest,receiptList,output]=process.argv.slice(2);
  if(process.argv.length!==8||!output?.endsWith('.json'))throw Error('Invalid argument count');
  const [planBytes,runtimeManifest,receipts]=await Promise.all([boundedFile(plan,1_048_576),
   boundedFile(manifest,65_536),boundedFile(receiptList,8192)]);
  const transactionHashes=decode(receipts);
  verifyDeploymentTransactionHashes(transactionHashes);
  const {sender,nonce}=readBaseDeploymentScope(planBytes,expectedPlanDigest);
  const candidate=creation(sender,nonce),source=slot=>baseCreationRpcSource(slot,sender,transactionHashes,candidate);
  const result=await prepareBaseWalletFactory({planBytes,expectedPlanDigest,runtimeManifest,contractSetDigest,
   transactionHashes,first:source('FIRST'),second:source('SECOND')});
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('Wrote one unsigned wallet-factory handoff; no signing or submission');
 }catch{
  console.error('No wallet-factory handoff written: verify file digests, configured providers, finalized creations and inactive state.');
  process.exitCode=1;
 }
}
