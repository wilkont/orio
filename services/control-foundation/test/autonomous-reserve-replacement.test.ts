import assert from 'node:assert/strict';
import test from 'node:test';
import {assessAutonomousReserveReplacement} from '../src/autonomous-reserve-replacement.ts';

const address=(n:number)=>'0x'+n.toString(16).padStart(40,'0');
const usd=10n**36n, master=address(3),replacement=address(4);
function fixture(){
 const original={asset:master,decimals:6,reserveUnits:'10000000',vaultUnits:'10000100',companyUnits:'100',
  lowerUsd36:String(usd*97n/100n),valuationDigest:'1'.repeat(64)};
 const target={asset:replacement,decimals:18,reserveUnits:'0',vaultUnits:'410',companyUnits:'410',
  lowerUsd36:String(usd),valuationDigest:'2'.repeat(64)};
 const oldClaim={payoutContract:address(5),asset:master,payableUnits:'420',custodyUnits:'420',obligationsDigest:'3'.repeat(64)};
 const before={chainId:'8453' as const,controller:address(1),currency:address(2),activeMaster:master,version:'6',
  supplyAtoms:String(9n*10n**18n),priceUsd36:String(usd),roundingUsd54:String(10n**53n),cycle:'1',phase:'1',
  holderBalancesDigest:'4'.repeat(64),activeEpoch:'0',reserves:[original,target],claims:[oldClaim]};
 const after={...structuredClone(before),activeMaster:replacement,version:'7',
  reserves:[{...original,reserveUnits:'0',vaultUnits:'100'},
   {...target,reserveUnits:String(93n*10n**17n),vaultUnits:String(93n*10n**17n+410n)}],
  claims:[{...oldClaim},{payoutContract:address(6),asset:replacement,payableUnits:'0',custodyUnits:'0',obligationsDigest:'5'.repeat(64)}]};
 return {before,after,receiptHash:'0x'+'6'.repeat(64),conversionFeeUnits:'0',holderAllocationUnits:'0',mintedAtoms:'0',burnedAtoms:'0'};
}

test('reserve leg conversion values actual backing in each denomination while old claims and company balances stay put',()=>{
 const result=assessAutonomousReserveReplacement(fixture());
 assert.equal(result.status,'REPLACEMENT_ARITHMETIC_RECONCILES');
 assert.equal(result.previousValueUsd54,String(97n*10n**53n));
 assert.equal(result.replacementValueUsd54,String(93n*10n**53n));
 assert.equal(result.valuationChangeUsd54,String(-4n*10n**53n));
 assert.equal(result.liabilityUsd54,String(91n*10n**53n));
 assert.equal(result.previousClaimBooks,1);
 assert.equal(result.swapAuthorized,false);
});
test('a real deficiency is explicit rather than recognized as appreciation or netted with funded claims',()=>{
 const f=fixture(),next=f.after.reserves[1]!;
 next.reserveUnits=String(9n*10n**18n);next.vaultUnits=String(BigInt(next.reserveUnits)+410n);
 const result=assessAutonomousReserveReplacement(f);
 assert.equal(result.status,'REPLACEMENT_DEFICIENCY_REQUIRES_REVIEW');
 assert.equal(result.shortfallUsd54,String(10n**53n));
 assert.equal(result.financialExecutionEnabled,false);
});
test('replacement rejects changed rights, old payout custody, revenue, and extra monetary events',()=>{
 for(const [alter,error] of [
  [(f:ReturnType<typeof fixture>)=>{f.after.holderBalancesDigest='7'.repeat(64);},/changes outstanding/],
  [(f:ReturnType<typeof fixture>)=>{f.after.claims.shift();},/original asset/],
  [(f:ReturnType<typeof fixture>)=>{f.after.claims[0]!.obligationsDigest='7'.repeat(64);},/original asset/],
  [(f:ReturnType<typeof fixture>)=>{f.after.reserves[0]!.companyUnits='90';f.after.reserves[0]!.vaultUnits='90';},/Company cash/],
  [(f:ReturnType<typeof fixture>)=>{f.after.reserves[1]!.valuationDigest='7'.repeat(64);},/admitted valuation/],
  [(f:ReturnType<typeof fixture>)=>{f.after.claims[1]!.custodyUnits='1';},/empty payout book/],
  [(f:ReturnType<typeof fixture>)=>{f.after.activeEpoch='3';},/atomic reserve replacement/],
  [(f:ReturnType<typeof fixture>)=>{f.conversionFeeUnits='1';},/fee-free/],
 ] as const){
  const f=fixture();alter(f);assert.throws(()=>assessAutonomousReserveReplacement(f),error);
 }
});
