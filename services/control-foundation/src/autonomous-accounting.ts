import type {AutonomousProof} from './finalized-autonomous.ts';
import {planPurchaseEpoch,planRedemptionEpoch,reconcileZeroSupply} from './monetary-engine.ts';
import type {MonetaryState,Ratio} from './monetary-engine.ts';
import {gasDigest} from './gas-policy.ts';

const same=(a:unknown,b:unknown)=>gasDigest(a)===gasDigest(b);
function ratio(n:bigint,d:bigint):Ratio{let a=n,b=d;while(b)[a,b]=[b,a%b];return {numerator:String(n/a),denominator:String(d/a)};}
export interface AutonomousAccountingSnapshot {state:MonetaryState;version:string;pending_units:string;company_units:string}
export type AutonomousJournalSink=(label:string,token:boolean|'USD54_MONETARY_MEMO',normal:'debit'|'credit',side:'debit'|'credit',units:bigint)=>void;

/** Deterministic transition for verified receipt proofs; has no RPC or database access. */
export function applyAutonomousExecution<T extends AutonomousAccountingSnapshot>(row:T,p:AutonomousProof,post:AutonomousJournalSink,now:string):T{
   if(row.version!==p.previousVersion)throw Error('Missing autonomous version');
   const valuation={masterAssetId:row.state.masterAssetId,electionId:row.state.electionId,usd36PerToken:p.masterUsd36,
    evidenceDigest:gasDigest(p),observedAt:now,expiresAt:new Date(Date.parse(now)+1000).toISOString(),issuanceAllowed:BigInt(p.masterUsd36)>=995n*10n**33n&&BigInt(p.masterUsd36)<=1005n*10n**33n};
   const requests=p.allocations.map((a,i)=>({id:String(i).padStart(4,'0'),masterUnits:a.gross,tokenAtoms:a.amount}));
   const plan=p.kind==='0'?planPurchaseEpoch(row.state,valuation,requests,now):p.kind==='1'&&requests.length?planRedemptionEpoch(row.state,valuation,requests,now):null;
   let state=plan?.next??row.state;
   if(p.kind==='2')state=reconcileZeroSupply(row.state,valuation,{expectedStateDigest:gasDigest(row.state),checkpointDigest:gasDigest(p),reserveMasterUnits:row.state.reserveMasterUnits,pendingRedemptionUnits:'0',unsettledCompanyFeeUnits:'0'},now);
   const actual={...row.state,supplyAtoms:p.supplyAtoms,priceUsd36:{numerator:p.referencePriceUsd36,denominator:'1'},reserveMasterUnits:p.reserveMasterUnits,
    roundingUsd36:ratio(BigInt(p.roundingUsd54),10n**18n),cycle:p.cycle,phase:(['GENESIS','ACTIVE','ZERO_SUPPLY_PENDING','ZERO_SUPPLY_RECONCILED'] as const)[Number(p.phase)]};
   if(!same(actual,state))throw Error('Autonomous contract and monetary engine disagree');
   let pending=BigInt(row.pending_units),company=BigInt(row.company_units);
   p.allocations.forEach((a,i)=>{
    const expected=plan?.allocations[i];if(!expected||a.fee!==expected.feeMasterUnits||a.company!==expected.companyMasterUnits||
     ('mintedAtoms' in expected?a.amount!==expected.mintedAtoms:a.payout!==expected.payoutMasterUnits))throw Error('Autonomous allocation mismatch');
    const fee=BigInt(a.company);company+=fee;
    if(p.kind==='0'){
     const backing=BigInt(a.gross)-fee;post('reserve_cash',false,'debit','debit',backing);post('backing',false,'credit','credit',backing);
     post('issuance',true,'debit','debit',BigInt(a.amount));post('wallet:'+a.owner,true,'credit','credit',BigInt(a.amount));
    }else{
     const payout=BigInt(a.payout),released=payout+fee;pending+=payout;
     post('reserve_cash',false,'debit','credit',released);post('backing',false,'credit','debit',released);
     post('claim_cash',false,'debit','debit',payout);post('claim_due:'+a.recipient,false,'credit','credit',payout);
     post('issuance',true,'debit','credit',BigInt(a.amount));post('wallet:'+a.owner,true,'credit','debit',BigInt(a.amount));
    }
    post('company_cash',false,'debit','debit',fee);post('company_revenue',false,'credit','credit',fee);
   });
   if(p.companyWithdrawal){const units=BigInt(p.companyWithdrawal.units);company-=units;post('company_cash',false,'debit','credit',units);post('company_distributions',false,'debit','debit',units);}
   const previousRounding=BigInt(row.state.roundingUsd36.numerator)*10n**18n/BigInt(row.state.roundingUsd36.denominator);
   const residual=BigInt(p.roundingUsd54)-previousRounding;
   if(residual<0n)throw Error('Rounding obligations cannot be released');
   post('rounding_control','USD54_MONETARY_MEMO','debit','debit',residual);post('restricted_rounding','USD54_MONETARY_MEMO','credit','credit',residual);
   if(String(pending)!==p.pendingClaims||String(company)!==p.companyUnits)throw Error('Unreconciled pending claims or company funds');
   return {...row,state,version:p.version,pending_units:String(pending),company_units:String(company)};
}

export function applyAutonomousPayout<T extends AutonomousAccountingSnapshot>(row:T,units:string,recipient:string,post:AutonomousJournalSink):T{
 const n=BigInt(units),remaining=BigInt(row.pending_units)-n;
 if(n<=0n||remaining<0n)throw Error('Payout exceeds outstanding funded claims');
 post('claim_cash',false,'debit','credit',n);post('claim_due:'+recipient,false,'credit','debit',n);
 return {...row,pending_units:String(remaining)};
}
