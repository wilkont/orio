import {createHash} from 'node:crypto';
import {AbiCoder,Interface,getCreate2Address,keccak256} from 'ethers';
import {chainAddress,chainHash} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';

const factoryAbi=new Interface([
 'function entryPoint() view returns (address)', 'function paymaster() view returns (address)',
 'function entryPointCodeHash() view returns (bytes32)', 'function paymasterCodeHash() view returns (bytes32)',
 'function getAddress(address,address[],uint256,uint48,bytes32) view returns (address)',
 'function createAccount(address,address[],uint256,uint48,bytes32) returns (address)',
]);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const zero='0x'+'0'.repeat(40);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const quantity=x=>typeof x==='string'&&/^[1-9][0-9]{0,6}(?![\s\S])/.test(x);

/** Prepare the exact Base factory call from admitted runtime and bytecode with no signing or submission. */
export async function prepareBaseWalletEnrollment({owner,guardians,threshold,delaySeconds,salt,creationCode,
 expectedCreationSha256,contractSetDigest,runtimeManifest,first,second,nowSeconds}){
 const initialOwner=chainAddress(owner),guardianList=Array.isArray(guardians)?guardians.map(chainAddress):[];
 const saltWord=chainHash(salt);
 if(initialOwner===zero||guardianList.length<2||guardianList.length>5||
  guardianList.some((guardian,index)=>guardian===zero||guardian===initialOwner||(index>0&&guardianList[index-1]>=guardian))||
  !quantity(threshold)||BigInt(threshold)<2n||BigInt(threshold)>BigInt(guardianList.length)||
  !quantity(delaySeconds)||BigInt(delaySeconds)<172800n||BigInt(delaySeconds)>2592000n)
  throw Error('Invalid wallet owner or recovery enrollment');
 if(!Buffer.isBuffer(creationCode)||!creationCode.length||creationCode.length>49_152||
    sha(creationCode)!==expectedCreationSha256)throw Error('Untrusted Base wallet creation bytecode');
 const bytecode=creationCode.toString('hex');
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest},runtimeManifest,first,second,nowSeconds);
 const byRole=new Map(runtime.contracts.map(contract=>[contract.role,contract]));
 const point=byRole.get('entry-point'),paymaster=byRole.get('paymaster'),factory=byRole.get('wallet-factory');
 const roles=new Set(runtime.contracts.map(contract=>contract.address));
 if(point?.address!==entryPoint||!paymaster||!factory||[initialOwner,...guardianList].some(address=>roles.has(address)))
  throw Error('Wallet enrollment requires the exact Base factory and distinct owner and guardian addresses');
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const args=[initialOwner,guardianList,threshold,delaySeconds,saltWord];
 const observed=await Promise.all([first,second].map(async reader=>{
  const readHash=async target=>{
   const code=await reader.request('eth_getCode',[target.address,pin]);
   if(typeof code!=='string'||code.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
      sha(Buffer.from(code.slice(2),'hex'))!==target.runtimeSha256)throw Error('Pinned gas runtime changed');
   return keccak256(code);
  };
  const [pointHash,paymasterHash]=await Promise.all([readHash(point),readHash(paymaster)]);
  const binding=[['entryPoint',point.address],['paymaster',paymaster.address],
   ['entryPointCodeHash',pointHash],['paymasterCodeHash',paymasterHash]];
  const assertRead=async (method,parameters,expected)=>{
   const value=await reader.request('eth_call',[{to:factory.address,data:factoryAbi.encodeFunctionData(method,parameters)},pin]);
   if(value!==factoryAbi.encodeFunctionResult(method,[expected]))throw Error('Factory enrollment binding disagrees: '+method);
  };
  await Promise.all(binding.map(([method,expected])=>assertRead(method,[],expected)));
  const constructor=AbiCoder.defaultAbiCoder().encode(['bytes32','address','bytes32','address','address[]','uint256','uint48'],
   [pointHash,paymaster.address,paymasterHash,initialOwner,guardianList,threshold,delaySeconds]);
  const initCodeHash=keccak256('0x'+bytecode+constructor.slice(2));
  const account=getCreate2Address(factory.address,saltWord,initCodeHash).toLowerCase();
  if(roles.has(account)||[initialOwner,...guardianList].includes(account))throw Error('Invalid derived wallet address');
  await assertRead('getAddress',args,account);
  if(await reader.request('eth_getCode',[account,pin])!=='0x')throw Error('Wallet already has runtime at the finalized checkpoint');
  return {account,initCodeHash};
 }));
 if(observed[0].account!==observed[1].account||observed[0].initCodeHash!==observed[1].initCodeHash)
  throw Error('Finalized wallet enrollment providers disagree');
 if(nowSeconds===undefined&&BigInt(Math.floor(Date.now()/1000))-BigInt(runtime.blockTimestamp)>3600n)
  throw Error('Wallet enrollment observation expired before completion');
 const data=factoryAbi.encodeFunctionData('createAccount',args);
 return {status:'UNSIGNED_BASE_WALLET_ENROLLMENT',chainId:'8453',contractSetDigest,factoryRuntimeSha256:factory.runtimeSha256,
  owner:initialOwner,guardians:guardianList,
  threshold,delaySeconds,salt:saltWord,...observed[0],checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash,
   timestamp:runtime.blockTimestamp},transaction:{to:factory.address,value:'0',data,callDigest:sha(Buffer.from(data.slice(2),'hex'))},
  gasQuotePrepared:false,customerConsentVerified:false,submitted:false};
}
