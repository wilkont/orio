import { autonomousConfiguration } from './finalized-autonomous.ts';
import type { AutonomousDeployment,AutonomousProof } from './finalized-autonomous.ts';
import { applyAutonomousExecution,applyAutonomousPayout } from './autonomous-accounting.ts';
import type { AutonomousAccountingSnapshot,AutonomousJournalSink } from './autonomous-accounting.ts';
import { initialMonetaryState } from './monetary-engine.ts';
import { gasDigest } from './gas-policy.ts';

type Position={transactionHash:string;blockHash:string;blockNumber:string};
type Payout=Position&{logIndex:string;transferLogIndex:string;units:string;recipient:string};
export type BaseShadowFact={action:'execution';proof:AutonomousProof}|{action:'payout';proof:Payout};
type Side='debit'|'credit';
type Account={asset:string;side:Side;units:bigint};
const integer=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;

/** In-memory settlement rehearsal only. Input proofs must already
 * have passed the independent receipt verifier. This is not a journal writer
 * and does not verify intervening logs, provider independence or live release. */
export function rehearseBaseAccounting(input:AutonomousDeployment,facts:readonly BaseShadowFact[],now:string){
 const c=autonomousConfiguration(input),asset=`erc20:${c.chainId}:${c.master}`,currency=`erc20:${c.chainId}:${c.currency}`;
 if(c.chainId!=='8453'||facts.length<1||facts.length>100)throw Error('Bounded Base shadow rehearsal required');
 let snapshot:AutonomousAccountingSnapshot={state:initialMonetaryState(asset,'autonomous:fixed-master',c.masterDecimals),
  version:'0',pending_units:'0',company_units:'0'};
 let cursor=BigInt(c.deploymentBlock),lastIndex=-1n,cursorHash='';
 const accounts=new Map<string,Account>(),consumed=new Set<string>(),journals:{externalRef:string;digest:string;postings:number}[]=[];
 const units=(label:string)=>accounts.get('aut_'+gasDigest([c.id,asset,label]))?.units??0n;
 for(const {action,proof} of structuredClone(facts)){
  const x=action==='execution'?proof.checkpointLogIndex:proof.logIndex;
  const indexes=action==='execution'?proof.receiptIndexes:[proof.logIndex,proof.transferLogIndex];
  const height=BigInt(proof.blockNumber),log=BigInt(x);
  if(!integer.test(proof.blockNumber)||!integer.test(x)||!hash.test(proof.transactionHash)||!hash.test(proof.blockHash)||
     height<cursor||height===cursor&&(log<=lastIndex||cursorHash&&proof.blockHash!==cursorHash)||
     !indexes.includes(x)||indexes.length>512||new Set(indexes).size!==indexes.length)
   throw Error('Invalid or out-of-order shadow receipt identity');
  for(const i of indexes){
   if(!integer.test(i)||BigInt(i)>log||height===cursor&&BigInt(i)<=lastIndex)
    throw Error('Shadow receipt index outside checkpoint');
   const ref=proof.transactionHash+'/'+i;
   if(consumed.has(ref))throw Error('Shadow receipt already consumed');
   consumed.add(ref);
  }
  const amounts=new Map<string,bigint>();
  const post:AutonomousJournalSink=(label,token,normal,side,amount)=>{
   if(amount<0n)throw Error('Negative shadow posting');
   if(amount===0n)return;
   const denomination=typeof token==='string'?token:token?currency:asset;
   const id='aut_'+gasDigest([c.id,denomination,label]);
   if(!accounts.has(id))accounts.set(id,{asset:denomination,side:normal,units:0n});
   amounts.set(id,(amounts.get(id)??0n)+(side==='debit'?amount:-amount));
  };
  snapshot=action==='execution'?applyAutonomousExecution(snapshot,proof,post,now):applyAutonomousPayout(snapshot,proof.units,proof.recipient,post);
  const totals=new Map<string,bigint>();
  const postings=[...amounts].filter(([,amount])=>amount!==0n).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,amount])=>{
   const account=accounts.get(id)!;
   account.units+=account.side==='debit'?amount:-amount;
   if(account.units<0n)throw Error('Negative protected balance in shadow rehearsal');
   totals.set(account.asset,(totals.get(account.asset)??0n)+amount);
   return {id,side:amount>0n?'debit':'credit',units:String(amount>0n?amount:-amount)};
  });
  if([...totals.values()].some(value=>value!==0n)||units('reserve_cash')!==BigInt(snapshot.state.reserveMasterUnits)||
     units('company_cash')!==BigInt(snapshot.company_units)||units('claim_cash')!==BigInt(snapshot.pending_units))
   throw Error('Shadow accounting does not reconcile');
  if(postings.length)journals.push({externalRef:`eip155:8453/tx:${proof.transactionHash}/log:${x}`,digest:gasDigest(postings),postings:postings.length});
  cursor=height;cursorHash=proof.blockHash;lastIndex=log;
 }
 return {status:'IN_MEMORY_BASE_ACCOUNTING_REHEARSAL' as const,version:snapshot.version,
  balances:{reserve:String(units('reserve_cash')),company:String(units('company_cash')),claims:String(units('claim_cash'))},
  cursor:{blockNumber:String(cursor),blockHash:cursorHash,logIndex:String(lastIndex)},journals,ledgerPosted:false};
}
