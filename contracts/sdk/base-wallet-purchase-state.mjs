import {Interface,keccak256,toUtf8Bytes} from 'ethers';
import {verifyBaseRuntimeAndReserve} from '../../services/control-foundation/src/base-reserve-custody.ts';

const uintMax=(1n<<256n)-1n;
const moneyAbi=new Interface(['function phase() view returns (uint8)',
 'function activeEpoch() view returns (uint256 id,uint48 closesAt,uint256 price,uint256 supply)']);
const uint=(value,positive=false)=>{
 if(typeof value!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value))throw Error('Invalid Base purchase integer');
 const result=BigInt(value);
 if(result>uintMax||positive&&result===0n)throw Error('Invalid Base purchase integer');
 return result;
};
const checked=value=>{
 if(value>uintMax)throw Error('Base purchase exceeds settlement precision');
 return value;
};
const ceil=(n,d)=>n/d+(n%d?1n:0n);

/** Trusted private reader. Combine only identical finalized activation and
 * reserve checkpoints; a moving checkpoint requires another observation. */
export async function observeBasePurchaseState(verified,input){
 if(!/^0x[0-9a-f]{64}(?![\s\S])/.test(verified.openingEvidenceDigest)||BigInt(verified.openingEvidenceDigest)===0n)
  throw Error('Base purchase requires a finalized issuance opening');
 if(verified.runtime.contractSetDigest!==input.contractSetDigest)throw Error('Base purchase release differs');
 const {reserve}=await verifyBaseRuntimeAndReserve(input);
 const {checkpoint}=reserve;
 if(checkpoint.blockHash!==verified.runtime.blockHash||checkpoint.blockNumber!==verified.runtime.blockNumber||
    reserve.controller!==verified.configuration.controller||reserve.master!==verified.configuration.master)
  throw Error('Base purchase observation differs from finalized activation checkpoint');
 if(reserve.status!=='ONCHAIN_RESERVE_ARITHMETIC_MATCHED'||!reserve.valuation.oracleAllowsIssuance)
  throw Error('Base purchase blocked by reserve or oracle');
 const read=async(reader)=>{
  const call=name=>reader.request('eth_call',[{to:reserve.controller,data:moneyAbi.encodeFunctionData(name)},
   {blockHash:checkpoint.blockHash,requireCanonical:true}]);
  const [phase,epoch]=await Promise.all([call('phase'),call('activeEpoch')]);
  const one=moneyAbi.decodeFunctionResult('phase',phase);
  const two=moneyAbi.decodeFunctionResult('activeEpoch',epoch);
  if(moneyAbi.encodeFunctionResult('phase',one)!==phase||moneyAbi.encodeFunctionResult('activeEpoch',two)!==epoch)
   throw Error('Noncanonical Base purchase state');
  return [String(one[0]),String(two[0]),phase,epoch];
 };
 const [a,b]=await Promise.all([read(input.first),read(input.second)]);
 if(a.some((value,i)=>value!==b[i]))throw Error('Base purchase state providers disagree');
 return {chainId:'8453',contractSetDigest:reserve.contractSetDigest,blockHash:checkpoint.blockHash,
  stateVersion:reserve.version,phase:a[0],activeEpoch:a[1],supplyAtoms:reserve.supplyAtoms,
  referencePriceUsd36:reserve.referencePriceUsd36,masterUsd36:reserve.valuation.masterUsd36,roundingUsd54:reserve.roundingUsd54,
  reserveMasterUnits:reserve.units.customerBacking};
}

/** Mirrors the Base purchase branch, not a promise of execution. The wallet
 * must still simulate the exact operation and enforce on-chain minMint/version. */
export function previewBasePurchase(verified,state,input){
 if(state?.chainId!=='8453'||state.contractSetDigest!==verified.runtime.contractSetDigest||
    state.blockHash!==verified.runtime.blockHash||!/^0x[0-9a-f]{64}(?![\s\S])/.test(state.blockHash)||
    state.stateVersion!==input.version||state.activeEpoch!=='0'||!['0','1','3'].includes(state.phase))
  throw Error('Base purchase requires matching open monetary state');
 uint(state.stateVersion);
 const gross=uint(input.grossMasterUnits,true),minimumAtoms=uint(input.minimumAtoms,true);
 const supply=uint(state.supplyAtoms),price=uint(state.referencePriceUsd36,true);
 const rounding=uint(state.roundingUsd54),reserve=uint(state.reserveMasterUnits);
 const unit=checked(uint(state.masterUsd36,true)*10n**12n);
 if((state.phase==='1')!==(supply>0n))throw Error('Base purchase supply differs from monetary phase');
 const fee=ceil(gross,100n),company=supply===0n?fee:fee/5n;
 const added=checked((fee-company)*unit);
 if(added&&added/supply===0n)throw Error('Base purchase appreciation below settlement precision');
 const nextPrice=checked(price+(supply?added/supply:0n));
 const net=checked((gross-fee)*unit),minted=net/nextPrice;
 if(checked(reserve*unit)<checked(supply*price+rounding))throw Error('Base purchase reserve is impaired');
 const postReserve=checked(reserve+gross-company),postRounding=checked(rounding+(supply?added%supply:0n)+net%nextPrice);
 if(checked(postReserve*unit)<checked(checked(supply+minted)*nextPrice+postRounding))
  throw Error('Base purchase would impair reserve coverage');
 // For zero supply, fee=ceil(gross/100) and net=floor(99*gross/100).
 // A positive-supply estimate must use the actual gross-dependent price.
 const minimumGross=supply===0n?String(ceil(ceil(price,unit)*100n,99n)):null;
 if(minted<minimumAtoms)throw Error(minimumGross&&minted===0n?
  'Base purchase would mint no ORIO at this checkpoint; minimum gross units: '+minimumGross:
  'Base purchase does not satisfy the minimum minted amount at this checkpoint');
 const fields={grossMasterUnits:String(gross),conversionFeeUnits:String(fee),companyFeeUnits:String(company),
  expectedMintAtoms:String(minted),currentReferencePriceUsd36:String(price),postFeeReferencePriceUsd36:String(nextPrice),
  masterUsd36:state.masterUsd36,minimumGrossMasterUnits:minimumGross,checkpointHash:state.blockHash,stateVersion:state.stateVersion};
 return {...fields,digest:keccak256(toUtf8Bytes(JSON.stringify(['ORIO-BASE-PURCHASE-PREVIEW/v1',state.contractSetDigest,...Object.values(fields)]))).slice(2)};
}
