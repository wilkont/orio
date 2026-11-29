import {chainAddress,chainHash} from './chain-evidence.ts';
import {gasDigest,gasUnits} from './gas-policy.ts';

interface ReserveLeg {
 asset:string; decimals:number; reserveUnits:string; vaultUnits:string; companyUnits:string;
 lowerUsd36:string; valuationDigest:string;
}
interface FundedClaimBook {
 payoutContract:string; asset:string; payableUnits:string; custodyUnits:string; obligationsDigest:string;
}
export interface ReserveRotationSnapshot {
 chainId:'8453'; controller:string; currency:string; activeMaster:string; version:string;
 supplyAtoms:string; priceUsd36:string; roundingUsd54:string; cycle:string; phase:string;
 holderBalancesDigest:string; activeEpoch:string; reserves:ReserveLeg[]; claims:FundedClaimBook[];
}
const uint=(v:string,positive=false)=>{
 const n=gasUnits(v,positive);
 if(n>=1n<<256n)throw Error('Reserve replacement integer exceeds contract precision');
 return n;
};
const strictAddress=(v:string)=>{
 if(chainAddress(v)!==v||BigInt(v)===0n)throw Error('Invalid reserve replacement address');
 return v;
};
const proofDigest=(v:string)=>{
 if(typeof v!=='string'||!/^[0-9a-f]{64}(?![\s\S])/.test(v)||BigInt('0x'+v)===0n)
  throw Error('Invalid reserve replacement evidence identity');
 return v;
};

/** Compare an independently observed atomic replacement's before/after facts.
 * Does not authenticate a route, price, trade, or claim set and cannot sign or
 * move assets. A separately verified and ordered receipt is a prerequisite. */
export function assessAutonomousReserveReplacement(input:{
 before:ReserveRotationSnapshot; after:ReserveRotationSnapshot; receiptHash:string; conversionFeeUnits:string; holderAllocationUnits:string;
 mintedAtoms:string; burnedAtoms:string;
}){
 const {before:b,after:a,receiptHash,conversionFeeUnits,holderAllocationUnits,mintedAtoms,burnedAtoms}=structuredClone(input);
 if(chainHash(receiptHash)!==receiptHash||BigInt(receiptHash)===0n||a.chainId!=='8453'||b.chainId!=='8453'||
   a.activeMaster===b.activeMaster||a.version!==String(uint(b.version)+1n)||
   !['0','1','2','3'].includes(b.phase)||a.activeEpoch!=='0'||b.activeEpoch!=='0'||
   [conversionFeeUnits,holderAllocationUnits,mintedAtoms,burnedAtoms].some(n=>n!=='0'))
  throw Error('Not an exact fee-free atomic reserve replacement');
 for(const k of ['controller','currency','supplyAtoms','priceUsd36','roundingUsd54','cycle','phase','holderBalancesDigest'] as const)
  if(a[k]!==b[k])throw Error('Reserve replacement changes outstanding ORIO rights');
 for(const v of [a.controller,a.currency,a.activeMaster,b.activeMaster])strictAddress(v);
 if(new Set([a.controller,a.currency,a.activeMaster,b.activeMaster]).size!==4)throw Error('Conflicting reserve identities');
 proofDigest(b.holderBalancesDigest);
 const liability=uint(b.supplyAtoms)*uint(b.priceUsd36,true)+uint(b.roundingUsd54);
 uint(b.cycle);
 const reserve=(state:ReserveRotationSnapshot)=>{
  if(state.reserves.length!==2)throw Error('Expected old and replacement reserve custody');
  const rows=new Map<string,ReserveLeg>();
  for(const row of state.reserves){
   const asset=strictAddress(row.asset);
   if(rows.has(asset)||![a.activeMaster,b.activeMaster].includes(asset)||!Number.isInteger(row.decimals)||row.decimals<0||row.decimals>18||
     uint(row.reserveUnits)+uint(row.companyUnits)!==uint(row.vaultUnits)||
     asset!==state.activeMaster&&row.reserveUnits!=='0')throw Error('Reserve replacement custody differs from its accounting');
   uint(row.lowerUsd36,true);proofDigest(row.valuationDigest);
   rows.set(asset,row);
  }
  return rows;
 };
 const before=reserve(b),after=reserve(a);
 for(const [asset,row] of before){
  const next=after.get(asset)!;
  if(row.companyUnits!==next.companyUnits||row.decimals!==next.decimals||row.valuationDigest!==next.valuationDigest||
    row.lowerUsd36!==next.lowerUsd36)throw Error('Company cash, denomination or admitted valuation changed during replacement');
 }
 const orderedClaims=(state:ReserveRotationSnapshot)=>{
  const rows=new Map<string,FundedClaimBook>();
  for(const book of state.claims){
   strictAddress(book.asset);const id=strictAddress(book.payoutContract);
   if(rows.has(id)||uint(book.payableUnits)>uint(book.custodyUnits))throw Error('Existing payout custody is impaired or duplicated');
   proofDigest(book.obligationsDigest);
   rows.set(id,book);
  }
  return rows;
 };
 const previousClaims=orderedClaims(b),nextClaims=orderedClaims(a);
 for(const [id,old] of previousClaims){
  const next=nextClaims.get(id);
  if(!next||next.asset!==old.asset||next.payableUnits!==old.payableUnits||next.custodyUnits!==old.custodyUnits||
    next.obligationsDigest!==old.obligationsDigest)
   throw Error('Funded claims must remain payable in their original asset and contract');
 }
 const newClaims=[...nextClaims].filter(([id])=>!previousClaims.has(id));
 if(newClaims.length!==1||newClaims[0]![1].asset!==a.activeMaster||
   newClaims[0]![1].payableUnits!=='0'||newClaims[0]![1].custodyUnits!=='0')
  throw Error('Expected one new empty payout book for the replacement asset');
 const value=(row:ReserveLeg)=>uint(row.reserveUnits)*uint(row.lowerUsd36)*10n**BigInt(18-row.decimals);
 const previousValue=value(before.get(b.activeMaster)!),replacementValue=value(after.get(a.activeMaster)!);
 const shortage=replacementValue<liability?liability-replacementValue:0n;
 const result={receiptHash,chainId:a.chainId,oldMaster:b.activeMaster,newMaster:a.activeMaster,
  previousValueUsd54:String(previousValue),replacementValueUsd54:String(replacementValue),liabilityUsd54:String(liability),
  valuationChangeUsd54:String(replacementValue-previousValue),shortfallUsd54:String(shortage),
  previousClaimBooks:previousClaims.size};
 return {...result,digest:gasDigest(result),status:shortage?'REPLACEMENT_DEFICIENCY_REQUIRES_REVIEW':'REPLACEMENT_ARITHMETIC_RECONCILES',
  financialExecutionEnabled:false,swapAuthorized:false};
}
