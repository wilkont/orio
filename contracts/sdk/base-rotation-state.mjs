import {Interface,sha256} from 'ethers';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {verifyRuntimeContractEvidence} from '../../services/control-foundation/src/runtime-contract-evidence.ts';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const baseUsdc='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const view=new Interface([
 'function launchApprovalDigest() view returns(bytes32)','function masterGeneration() view returns(uint256)',
 'function currency() view returns(address)','function vault() view returns(address)','function master() view returns(address)',
 'function payouts() view returns(address)','function originalClaims() view returns(address)',
 'function replacementMaster() view returns(address)','function oracle() view returns(address)',
 'function replacementOracle() view returns(address)','function replacementRoute() view returns(address)',
 'function asset() view returns(address)','function controller() view returns(address)','function masterAsset() view returns(address)',
 'function stateVersion() view returns(uint256)','function origin() view returns(uint48)','function admissionSeconds() view returns(uint48)',
 'function decimals() view returns(uint8)','function unitScale() view returns(uint256)',
 'function companyRecipient() view returns(address)',
 'function claimable(address) view returns(uint256)',
]);
const digest=/^0x[0-9a-f]{64}(?![\s\S])/;
const addr=/^0x[0-9a-f]{40}(?![\s\S])/;

/** Two-source and exact-code reader for the new ABI only. The independently
 * established activation and future claim-book pins are trusted release inputs. */
export async function observeBaseRotationState({manifest,contractSetDigest,expectedActivationDigest,newClaims,first,second,nowSeconds,recipient}){
 if(typeof expectedActivationDigest!=='string'||!digest.test(expectedActivationDigest)||BigInt(expectedActivationDigest)===0n||
    typeof newClaims?.address!=='string'||!addr.test(newClaims.address)||BigInt(newClaims.address)===0n||
    typeof newClaims?.runtimeSha256!=='string'||!/^[0-9a-f]{64}(?![\s\S])/.test(newClaims.runtimeSha256)||
    recipient!==undefined&&(typeof recipient!=='string'||!addr.test(recipient)||BigInt(recipient)===0n))
  throw Error('Trusted activation and replacement claim-book pins are required');
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest},manifest,first,second,nowSeconds);
 const roles=new Map(runtime.contracts.map(row=>[row.role,row.address]));
 const controller=roles.get('rotation-controller'),currency=roles.get('currency'),vault=roles.get('reserve-vault'),
  original=roles.get('original-claims'),initialOracle=roles.get('original-oracle'),replacement=roles.get('replacement-master'),
  replacementOracle=roles.get('replacement-oracle'),route=roles.get('replacement-route');
 if(roles.get('original-master')!==baseUsdc||![controller,currency,vault,original,initialOracle,replacement,replacementOracle,route].every(Boolean)||
    [...roles.values()].includes(newClaims.address))throw Error('Incomplete or conflicting rotation release roles');
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const read=async(reader)=>{
  const call=async(to,name,args=[])=>{
   const raw=await reader.request('eth_call',[{to,data:view.encodeFunctionData(name,args)},pin]);
   const fields=view.decodeFunctionResult(name,raw);
   if(view.encodeFunctionResult(name,fields)!==raw)throw Error('Noncanonical rotation readback');
   return typeof fields[0]==='bigint'?String(fields[0]):fields[0].toLowerCase();
  };
  const [approval,gen,activeMaster,active,oracle,stateVersion,origin,period,unitScale,companyRecipient]=await Promise.all(
   ['launchApprovalDigest','masterGeneration','master','payouts','oracle','stateVersion','origin','admissionSeconds','unitScale','companyRecipient']
    .map(name=>call(controller,name)));
  if(approval!==expectedActivationDigest||!['0','1'].includes(gen))throw Error('Unverified rotation activation or generation');
  const expected=gen==='0'?[baseUsdc,original,initialOracle]:[replacement,newClaims.address,replacementOracle];
  if([activeMaster,active,oracle].some((actual,i)=>actual!==expected[i]))throw Error('Active master or claims binding changed');
  const bindings=[[controller,'currency',currency],[controller,'vault',vault],[controller,'originalClaims',original],
   [controller,'replacementMaster',replacement],[controller,'replacementOracle',replacementOracle],[controller,'replacementRoute',route],
   [vault,'controller',controller],[vault,'masterAsset',activeMaster],[original,'controller',controller],[original,'asset',baseUsdc]];
  if(gen==='1'){
   const code=await reader.request('eth_getCode',[active,pin]);
   if(typeof code!=='string'||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||code.length>49154||
      sha256(code).slice(2)!==newClaims.runtimeSha256)throw Error('Replacement claim-book runtime differs');
   bindings.push([active,'controller',controller],[active,'asset',activeMaster]);
  }
  const decimals=Number(await call(activeMaster,'decimals'));
  if(decimals>18||gen==='0'&&decimals!==6||unitScale!==String(10n**BigInt(18-decimals)))
   throw Error('Active payout denomination differs from ledger scale');
  await Promise.all(bindings.map(async ([target,method,value])=>{
   if(await call(target,method)!==value)throw Error('Rotation custody binding mismatch');
  }));
  const books=gen==='0'?[{generation:'0',asset:baseUsdc,address:original}]:
    [{generation:'0',asset:baseUsdc,address:original},{generation:'1',asset:activeMaster,address:active}];
  const amounts=recipient===undefined?undefined:
   await Promise.all(books.map(async book=>({...book,units:await call(book.address,'claimable',[recipient])})));
  const again=chainObject(await reader.request('eth_getBlockByNumber',['0x'+BigInt(runtime.blockNumber).toString(16),false]));
  if(chainHash(again.hash)!==runtime.blockHash||String(chainQuantity(again.number))!==runtime.blockNumber||
     String(chainQuantity(again.timestamp))!==runtime.blockTimestamp)throw Error('Rotation observation anchor changed');
  return {generation:gen,stateVersion,origin,period,activeMaster,activeClaims:active,decimals,books,companyRecipient,
   ...(amounts?{recipientClaims:{recipient,books:amounts}}:{})};
 };
 const [one,two]=await Promise.all([read(first),read(second)]);
 if(gasDigest(one)!==gasDigest(two))throw Error('Rotation observations disagree');
 return {...one,status:'BASE_ROTATION_STATE_OBSERVED_ONLY',chainId:'8453',controller,currency,vault,
  approvalSetDigest:expectedActivationDigest,runtime,financialExecutionEnabled:false};
}
