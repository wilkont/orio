import {getCreateAddress,Interface,keccak256,sha256} from 'ethers';
import {chainAddress,chainHash,chainObject,chainQuantity,finalizedReceipt}
 from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';
import {verifyBaseRotationControllerRuntime} from './base-rotation-runtime.mjs';

const zero='0x'+'0'.repeat(64),master='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const roles={originalOracle:'original-oracle',currency:'currency',locks:'settlement-locks',reserveVault:'reserve-vault',
 originalClaims:'original-claims',replacementOracle:'replacement-oracle',replacementRoute:'replacement-route'};
const addressNames=['currency','locks','vault','master','payouts','originalClaims','oracle','replacementMaster','replacementOracle',
 'replacementRoute','companyRecipient','launchAuthority','controller','masterAsset','asset','settlementLocker','first','second','maker',
 'sourceAsset','replacementAsset'];
const numberNames=['stateVersion','masterGeneration','phase','cycle','referencePriceUsd36','roundingUsd54','origin','admissionSeconds',
 'unitScale','replacementScale','maximumReplacementLossBps','totalSupply','reserveUnits','totalOwed','numerator','denominator',
 'maximumInput','deadline','decimals'];
const abi=new Interface([...addressNames.map(n=>`function ${n}() view returns(address)`),
 ...numberNames.map(n=>`function ${n}() view returns(uint256)`),'function firstCodeHash() view returns(bytes32)',
 'function secondCodeHash() view returns(bytes32)','function launchApprovalDigest() view returns(bytes32)',
 'function activeEpoch() view returns(uint256,uint48,uint256,uint256)','function used() view returns(bool)',
 'function companyFees(address) view returns(uint256)']);
const hex=n=>'0x'+n.toString(16);
const hash=bytes=>sha256(bytes).slice(2);
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x);
const create=(from,nonce)=>getCreateAddress({from,nonce}).toLowerCase();

export function readPinnedRotationHandoff(bytes,pin){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>128_000||!digest(pin)||hash(bytes)!==pin)
  throw Error('Rotation deployment handoff differs from its independent pin');
 const h=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
 if(h.status!=='UNSIGNED_BASE_ROTATION_CONTROLLER_HANDOFF'||h.schemaVersion!==1||h.chainId!=='8453'||h.valueWei!=='0'||
    h.signed!==false||h.submitted!==false||h.financialExecutionEnabled!==false||
    ![h.configurationSha256,h.releaseDigest,h.externalContractSetDigest].every(digest)||
    typeof h.initCode!=='string'||h.initCode.length>98_306||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(h.initCode)||
    keccak256(h.initCode)!==h.initCodeKeccak256||typeof h.nonce!=='string'||!/^(0|[1-9][0-9]{0,19})(?![\s\S])/.test(h.nonce)||
    BigInt(h.nonce)>=(1n<<64n)-1n||h.controller!==create(h.deployer,BigInt(h.nonce)))throw Error('Invalid pinned rotation deployment handoff');
 const child=chainObject(h.children);
 if(Object.keys(child).length!==8||[...Object.keys(roles),'futureReplacementClaims'].some((role,i)=>child[role]!==create(h.controller,i+1))||
    h.originalClaims?.address!==child.originalClaims||h.newClaims?.address!==child.futureReplacementClaims||
    ![h.originalClaims?.runtimeSha256,h.newClaims?.runtimeSha256].every(digest))throw Error('Invalid pinned rotation children');
 return h;
}

export function baseRotationDeploymentReadScope(handoff,handoffSha256,transactionHash){
 const {deployer}=readPinnedRotationHandoff(handoff,handoffSha256),tx=chainHash(transactionHash);
 if(tx===zero)throw Error('Missing rotation deployment transaction');
 return {sender:deployer,transactionHash:tx};
}

export async function verifyRotationExternalRuntime(h,externalManifest,first,second,nowSeconds){
 const r=h.replacement;
 const external=await verifyRuntimeContractEvidence({chainId:h.chainId,contractSetDigest:h.externalContractSetDigest},
  externalManifest,first,second,nowSeconds);
 const rolesByName=new Map(external.contracts.map(x=>[x.role,x]));
 const expectations={'original-master':master,'replacement-master':r.asset,'launch-authority':h.launchAuthority,
  'original-source-first':h.initialSources[0],'original-source-second':h.initialSources[1],
  'replacement-source-first':r.sources[0],'replacement-source-second':r.sources[1]};
 if(external.contracts.length>56||Object.entries(expectations).some(([role,address])=>rolesByName.get(role)?.address!==address)||
    external.contracts.some(x=>[h.controller,...Object.values(h.children)].includes(x.address)||
     ['rotation-controller',...Object.values(roles)].includes(x.role)))throw Error('External rotation manifest does not match the deployment scope');
 return {external,rolesByName};
}

export async function readExactRotationCreation(reader,h,tx){
 if(tx===zero)throw Error('Missing rotation deployment transaction');
 const proof=await finalizedReceipt(reader,h.chainId,tx),height=BigInt(proof.blockNumber),receipt=proof.receipt;
 if(height===0n||receipt.to!==null||chainAddress(receipt.from)!==h.deployer||chainAddress(receipt.contractAddress)!==h.controller||
    !Array.isArray(receipt.logs)||receipt.logs.length)throw Error('Receipt is not the exact inactive rotation deployment');
 const transaction=chainObject(await reader.request('eth_getTransactionByHash',[tx]));
 if(chainHash(transaction.hash)!==tx||transaction.to!==null||chainAddress(transaction.from)!==h.deployer||
    chainHash(transaction.blockHash)!==proof.blockHash||chainQuantity(transaction.blockNumber)!==height||
    chainQuantity(transaction.transactionIndex)!==chainQuantity(receipt.transactionIndex)||
    chainQuantity(transaction.nonce)!==BigInt(h.nonce)||chainQuantity(transaction.value)!==0n||transaction.input!==h.initCode)
  throw Error('Rotation deployment transaction differs from pinned creation bytes');
 const block=chainObject(await reader.request('eth_getBlockByNumber',[hex(height),false]));
 if(chainHash(block.hash)!==proof.blockHash||chainQuantity(block.number)!==height)throw Error('Rotation deployment block identity changed');
 return {proof,height,receipt,transaction,block,origin:chainQuantity(block.timestamp)};
}

/** Finalized direct creation and inactive state, not funding, launch or legal approval. */
export async function observeInactiveBaseRotationDeployment({handoff,handoffSha256,externalManifest,transactionHash,first,second,nowSeconds}){
 const h=readPinnedRotationHandoff(handoff,handoffSha256),tx=chainHash(transactionHash),r=h.replacement;
 if(tx===zero)throw Error('Missing rotation deployment transaction');
 const {external,rolesByName}=await verifyRotationExternalRuntime(h,externalManifest,first,second,nowSeconds);
 const child=h.children,head={blockHash:external.blockHash,requireCanonical:true};
 const read=async reader=>{
  const {proof,height,origin}=await readExactRotationCreation(reader,h,tx);
  if(height===0n||height>BigInt(external.blockNumber)||height===BigInt(external.blockNumber)&&proof.blockHash!==external.blockHash||
    origin>BigInt(external.blockTimestamp)||
    BigInt(r.deadline)<=BigInt(external.blockTimestamp))throw Error('Deployment block or route deadline invalid');
  const deploymentPin={blockHash:proof.blockHash,requireCanonical:true};
  const code=async (address,pin)=>{
   const value=await reader.request('eth_getCode',[address,pin]);
   if(typeof value!=='string'||value.length>49_154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(value))
    throw Error('Missing or malformed rotation deployment runtime');
   return value;
  };
  let controllerBytes;
  const created=await Promise.all([['rotation-controller',h.controller],...Object.entries(roles).map(([key,role])=>[role,child[key]])]
   .map(async ([role,address])=>{
    const deployed=await code(address,deploymentPin),atHead=proof.blockHash===external.blockHash?deployed:await code(address,head);
    if(deployed!==atHead)throw Error('Rotation deployment runtime changed before readback');
    const runtimeSha256=hash(deployed);
    if(role==='rotation-controller')controllerBytes=deployed;
    if(role==='original-claims'&&runtimeSha256!==h.originalClaims.runtimeSha256)throw Error('Original claim book does not match the compiler pin');
    return {role,address,runtimeSha256};
   }));
  for(const pin of proof.blockHash===external.blockHash?[head]:[deploymentPin,head])
   if(await reader.request('eth_getCode',[h.newClaims.address,pin])!=='0x')
   throw Error('Future rotation claim book already exists');
  const call=async(to,name,args=[])=>{
   const data=abi.encodeFunctionData(name,args),raw=await reader.request('eth_call',[{to,data},head]);
   const out=abi.decodeFunctionResult(name,raw);
   if(abi.encodeFunctionResult(name,out)!==raw)throw Error('Noncanonical inactive rotation readback');
   return Array.from(out,x=>typeof x==='bigint'?String(x):typeof x==='string'?x.toLowerCase():x);
  };
  const sourceHash=async (role,address)=>{
   const runtime=await code(address,head);
   if(hash(runtime)!==rolesByName.get(role).runtimeSha256)throw Error('Rotation source code differs from its pin');
   return keccak256(runtime);
  };
  const m=await call(r.asset,'decimals'),replacementDecimals=Number(m[0]);
  if(replacementDecimals>18)throw Error('Unsupported replacement asset precision');
  const controllerRuntime=verifyBaseRotationControllerRuntime(h,controllerBytes,origin,BigInt(replacementDecimals));
  const c=h.controller,v=child.reserveVault,o=child.originalOracle,j=child.replacementOracle,route=child.replacementRoute;
  const checks=[[c,'currency',child.currency],[c,'locks',child.locks],[c,'vault',v],[c,'master',master],
   [c,'payouts',child.originalClaims],[c,'originalClaims',child.originalClaims],[c,'oracle',o],[c,'replacementOracle',j],
   [c,'replacementMaster',r.asset],[c,'replacementRoute',route],[c,'companyRecipient',h.companyRecipient],
   [c,'launchAuthority',h.launchAuthority],[c,'launchApprovalDigest',zero],[c,'stateVersion','0'],[c,'masterGeneration','0'],
   [c,'phase','0'],[c,'cycle','0'],[c,'referencePriceUsd36',String(10n**36n)],[c,'roundingUsd54','0'],
   [c,'origin',String(origin)],[c,'admissionSeconds',h.admissionSeconds],[c,'unitScale',String(10n**12n)],
   [c,'replacementScale',String(10n**BigInt(18-replacementDecimals))],[c,'maximumReplacementLossBps',r.maximumLossBps],
   [master,'decimals','6'],[v,'controller',c],[v,'masterAsset',master],[v,'reserveUnits','0'],
   [v,'companyFees','0',[master]],[v,'companyFees','0',[r.asset]],
   [child.currency,'controller',c],[child.currency,'settlementLocker',child.locks],[child.currency,'totalSupply','0'],
   [child.locks,'currency',child.currency],[child.locks,'controller',c],[child.originalClaims,'asset',master],
   [child.originalClaims,'controller',c],[child.originalClaims,'totalOwed','0'],[o,'first',h.initialSources[0]],
   [o,'second',h.initialSources[1]],[j,'first',r.sources[0]],[j,'second',r.sources[1]],
   [route,'vault',v],[route,'maker',r.maker],[route,'sourceAsset',master],[route,'replacementAsset',r.asset],
   [route,'numerator',r.numerator],[route,'denominator',r.denominator],[route,'maximumInput',r.maximumInput],
   [route,'deadline',r.deadline],[route,'used',false]];
  for(const [asset,oracle,sources] of [['original',o,h.initialSources],['replacement',j,r.sources]])
   for(const [i,position] of ['first','second'].entries())checks.push([oracle,position+'CodeHash',await sourceHash(asset+'-source-'+position,sources[i])]);
  for(let i=0;i<checks.length;i+=6){
   const group=checks.slice(i,i+6),observed=await Promise.allSettled(group.map(([target,name,,args])=>call(target,name,args)));
   for(const [index,result] of observed.entries()){
    if(result.status==='rejected')throw result.reason;
    if(result.value[0]!==group[index][2])throw Error('Inactive rotation state mismatch: '+group[index][1]);
   }
  }
  if((await call(c,'activeEpoch')).some(x=>x!=='0'))throw Error('Inactive rotation deployment has an admitted epoch');
  for(const [n,d,t] of [[height,proof.blockHash,origin],[BigInt(external.blockNumber),external.blockHash,BigInt(external.blockTimestamp)]]){
   const anchor=chainObject(await reader.request('eth_getBlockByNumber',[hex(n),false]));
   if(chainHash(anchor.hash)!==d||chainQuantity(anchor.number)!==n||chainQuantity(anchor.timestamp)!==t)
    throw Error('Rotation deployment observation anchor changed');
  }
  return {created,controllerRuntime,blockHash:proof.blockHash,blockNumber:proof.blockNumber,origin:String(origin)};
 };
 const reads=await Promise.allSettled([read(first),read(second)]);
 for(const result of reads)if(result.status==='rejected')throw result.reason;
 const [one,two]=reads.map(result=>result.value);
 if(JSON.stringify(one)!==JSON.stringify(two))throw Error('Finalized rotation deployment observations disagree');
 const manifest={schemaVersion:1,chainId:h.chainId,contracts:[...one.created,...external.contracts].sort((a,b)=>a.role<b.role?-1:1)};
 const contractSetDigest=hash(Buffer.from(JSON.stringify(manifest)));
 return {status:'BASE_ROTATION_DEPLOYMENT_OBSERVED_INACTIVE',chainId:h.chainId,handoffSha256,transactionHash:tx,
  controller:h.controller,deploymentBlockHash:one.blockHash,deploymentBlockNumber:one.blockNumber,origin:one.origin,
  observedBlockHash:external.blockHash,observedBlockNumber:external.blockNumber,sources:external.sources,
  manifest,contractSetDigest,controllerRuntime:one.controllerRuntime,newClaims:h.newClaims,financialExecutionEnabled:false};
}
