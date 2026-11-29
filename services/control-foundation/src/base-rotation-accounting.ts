import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {Posting,Side} from './ledger.ts';
import {assessAutonomousReserveReplacement} from './autonomous-reserve-replacement.ts';
import type {ReserveRotationSnapshot} from './autonomous-reserve-replacement.ts';
import {chainObject} from './chain-evidence.ts';
import {gasDigest} from './gas-policy.ts';

const sha=/^[a-f0-9]{64}(?![\s\S])/;
const uint=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
export const rotationAccount=(controller:string,asset:string,label:string)=>
 'aut_'+gasDigest([controller,asset,label]);

/** Requires independently pinned receipt and before/after custody evidence.
 * Generic financial deployments and original databases are not writable. */
export async function rehearseBaseRotationJournal(pool:Pool,bytes:Buffer,expectedDigest:string){
 const url=new URL(pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
 if(url.protocol!=='postgresql:'||!['localhost','127.0.0.1'].includes(url.hostname)||url.username!=='postgres'||
    url.search||url.hash||!/^orio_test_rotation_[a-f0-9]{32}(?![\s\S])/.test(db))
  throw Error('Reserve rotation requires a disposable local ledger');
 if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>96_000||!sha.test(expectedDigest)||
    createHash('sha256').update(bytes).digest('hex')!==expectedDigest)throw Error('Untrusted reserve rotation evidence');
 const p=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
 const before=p.before as ReserveRotationSnapshot,after=p.after as ReserveRotationSnapshot;
 const {digest,status,ledgerPosted,financialExecutionEnabled,...proof}=chainObject(p.receipt);
 const old=before.reserves.find(row=>row.asset===before.activeMaster)!,next=after.reserves.find(row=>row.asset===after.activeMaster)!;
 const assess=assessAutonomousReserveReplacement({before,after,receiptHash:String(proof.transactionHash),
  conversionFeeUnits:'0',holderAllocationUnits:'0',mintedAtoms:'0',burnedAtoms:'0'});
 const indices=[proof.startLogIndex,...(Array.isArray(proof.transferLogIndices)?proof.transferLogIndices:[]),
  proof.routeLogIndex,proof.rotationLogIndex,proof.checkpointLogIndex];
 if(Object.keys(p).length!==3||status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||
    financialExecutionEnabled!==false||digest!==gasDigest(proof)||proof.chainId!=='8453'||proof.controller!==before.controller||
    proof.oldAsset!==before.activeMaster||proof.newAsset!==after.activeMaster||
    proof.previousVersion!==before.version||proof.version!==after.version||proof.supplyAtoms!==after.supplyAtoms||
    proof.referencePriceUsd36!==after.priceUsd36||proof.roundingUsd54!==after.roundingUsd54||proof.cycle!==after.cycle||
    proof.phase!==after.phase||proof.outgoing!==old.reserveUnits||proof.received!==next.reserveUnits||
    proof.priorValueUsd54!==assess.previousValueUsd54||proof.replacementValueUsd54!==assess.replacementValueUsd54||
    proof.activeCompanyUnits!==next.companyUnits||!before.claims.some(book=>book.payoutContract===proof.oldClaims&&book.asset===before.activeMaster)||
    !after.claims.some(book=>book.payoutContract===proof.newClaims&&book.asset===after.activeMaster)||
    indices.length!==7||indices.some((i,n)=>typeof i!=='string'||!uint.test(i)||n>0&&BigInt(i)<=BigInt(indices[n-1])))
  throw Error('Finalized rotation receipt differs from exact prior and replacement state');
 if(assess.status!=='REPLACEMENT_ARITHMETIC_RECONCILES')throw Error('Reserve deficiency requires separate resolution');
 const asset=(value:string)=>'erc20:8453:'+value,controller=before.controller;
 const ref=(index:unknown)=>'eip155:8453/tx:'+proof.transactionHash+'/log:'+index;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query('SELECT current_database() AS db, session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected rotation ledger identity');
  const prior=(await client.query('SELECT * FROM orio_rotation.prior_checkpoints WHERE controller=$1 FOR UPDATE',[controller])).rows[0];
  if(!prior||prior.snapshot_digest!==gasDigest(before))throw Error('Missing pinned prior reserve checkpoint');
  const saved=(await client.query('SELECT * FROM orio_rotation.rehearsed_rotations WHERE controller=$1',[controller])).rows[0];
  if(saved){
   if(saved.evidence_sha256!==expectedDigest)throw Error('Conflicting rotation receipt replay');
   await client.query('COMMIT');
   return {journalSequence:String(saved.journal_sequence),financialExecutionEnabled:false};
  }
  const head=(await client.query('SELECT event_hash FROM orio_ledger.chain_head WHERE singleton FOR UPDATE')).rows[0];
  if(head?.event_hash!==prior.ledger_head_hash)throw Error('Prior rotation ledger head changed');
  const postings:Posting[]=[];
  const check=async(snapshot:ReserveRotationSnapshot)=>{
   const balance=async(denomination:string,label:string,units:string)=>{
    const id=rotationAccount(controller,denomination,label);
    const row=(await client.query('SELECT units::text FROM orio_ledger.balances WHERE id=$1',[id])).rows[0];
    if((row?.units??'0')!==units)throw Error('Reserve rotation ledger balance differs: '+label);
   };
   for(const r of snapshot.reserves){
    const denomination=asset(r.asset);
    await balance(denomination,'reserve_cash',r.reserveUnits);
    await balance(denomination,'backing',r.reserveUnits);
    await balance(denomination,'company_cash',r.companyUnits);
    const claims=snapshot.claims.filter(book=>book.asset===r.asset).reduce((sum,b)=>sum+BigInt(b.payableUnits),0n);
    await balance(denomination,'claim_cash',String(claims));
   }
   await balance(asset(snapshot.currency),'issuance',snapshot.supplyAtoms);
  };
  await check(before);
  const post=async(denomination:string,label:string,normal:Side,side:Side,units:string)=>{
   if(units==='0')return;
   const accountId=rotationAccount(controller,denomination,label);
   await client.query('SELECT orio_ledger.create_account($1,$2,$3,false)',[accountId,denomination,normal]);
   postings.push({accountId,side,units});
  };
  await post(asset(old.asset),'reserve_cash','debit','credit',old.reserveUnits);
  await post(asset(old.asset),'backing','credit','debit',old.reserveUnits);
  await post(asset(next.asset),'reserve_cash','debit','debit',next.reserveUnits);
  await post(asset(next.asset),'backing','credit','credit',next.reserveUnits);
  const change=BigInt(assess.valuationChangeUsd54);
  if(change!==0n){
   const loss=change<0n,amount=String(loss?-change:change);
   await post('USD54_ROTATION_MEMO',loss?'rotation_loss':'rotation_gain',loss?'debit':'credit',loss?'debit':'credit',amount);
   await post('USD54_ROTATION_MEMO',loss?'loss_offset':'gain_offset',loss?'credit':'debit',loss?'credit':'debit',amount);
  }
  for(const index of indices)await client.query('INSERT INTO orio_settlement.receipt_claims VALUES($1,$2,$3)',
   [ref(index),'monetary',ref(proof.checkpointLogIndex)]);
  const journal=(await client.query('SELECT sequence::text FROM orio_ledger.post_journal($1,$2,$3,$4::jsonb)',
   ['rotate:'+controller,ref(proof.checkpointLogIndex),'Reserve replacement with no conversion fee or appreciation',JSON.stringify(postings)])).rows[0];
  await check(after);
  await client.query('INSERT INTO orio_rotation.rehearsed_rotations VALUES($1,$2,$3,$4)',
   [controller,expectedDigest,journal.sequence,gasDigest(after)]);
  await client.query('COMMIT');
  return {journalSequence:String(journal.sequence),financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
