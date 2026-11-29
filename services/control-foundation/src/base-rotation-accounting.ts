import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {Posting,Side} from './ledger.ts';
import {assessAutonomousReserveReplacement} from './autonomous-reserve-replacement.ts';
import type {ReserveRotationSnapshot} from './autonomous-reserve-replacement.ts';
import {chainObject} from './chain-evidence.ts';
import {gasDigest} from './gas-policy.ts';
import {initialMonetaryState} from './monetary-engine.ts';
import {applyAutonomousExecution} from './autonomous-accounting.ts';
import type {AutonomousAccountingSnapshot,AutonomousJournalSink} from './autonomous-accounting.ts';
import type {AutonomousProof} from './finalized-autonomous.ts';

const sha=/^[a-f0-9]{64}(?![\s\S])/;
const uint=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const hash=/^0x[0-9a-f]{64}(?![\s\S])/;
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
export const rotationAccount=(controller:string,asset:string,label:string)=>
 'aut_'+gasDigest([controller,asset,label]);
const phases=['GENESIS','ACTIVE','ZERO_SUPPLY_PENDING','ZERO_SUPPLY_RECONCILED'] as const;
function normalizeRounding(n:bigint,d=10n**18n){
 let a=n,b=d;while(b)[a,b]=[b,a%b];
 return {numerator:String(n/a),denominator:String(d/a)};
}

function disposableDatabase(pool:Pool){
 const url=new URL(pool.options.connectionString??'about:blank'),db=url.pathname.slice(1);
 if(url.protocol!=='postgresql:'||!['localhost','127.0.0.1'].includes(url.hostname)||url.username!=='postgres'||
    url.search||url.hash||!/^orio_test_rotation_[a-f0-9]{32}(?![\s\S])/.test(db))
  throw Error('Reserve rotation requires a disposable local ledger');
 return db;
}
function readEvidence(bytes:Buffer,expectedDigest:string,maximum=96_000){
 if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>maximum||!sha.test(expectedDigest)||
    createHash('sha256').update(bytes).digest('hex')!==expectedDigest)throw Error('Untrusted reserve rotation evidence');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

/** Requires independently pinned receipt and before/after custody evidence.
 * Generic financial deployments and original databases are not writable. */
export async function rehearseBaseRotationJournal(pool:Pool,bytes:Buffer,expectedDigest:string){
 const db=disposableDatabase(pool),p=readEvidence(bytes,expectedDigest);
 const before=p.before as ReserveRotationSnapshot,after=p.after as ReserveRotationSnapshot;
 const {digest,status,ledgerPosted,financialExecutionEnabled,...proof}=chainObject(p.receipt);
 const old=before.reserves.find(row=>row.asset===before.activeMaster)!,next=after.reserves.find(row=>row.asset===after.activeMaster)!;
 const assess=assessAutonomousReserveReplacement({before,after,receiptHash:String(proof.transactionHash),
  conversionFeeUnits:'0',holderAllocationUnits:'0',mintedAtoms:'0',burnedAtoms:'0'});
 const indices=[proof.startLogIndex,...(Array.isArray(proof.transferLogIndices)?proof.transferLogIndices:[]),
  proof.routeLogIndex,proof.rotationLogIndex,proof.checkpointLogIndex];
 if(Object.keys(p).length!==3||status!=='FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED'||ledgerPosted!==false||
    financialExecutionEnabled!==false||digest!==gasDigest(proof)||proof.chainId!=='8453'||proof.controller!==before.controller||
    typeof proof.blockNumber!=='string'||!uint.test(proof.blockNumber)||proof.blockNumber==='0'||
    typeof proof.blockHash!=='string'||!hash.test(proof.blockHash)||
    !pinned(proof.companyRecipient,address)||BigInt(proof.companyRecipient)===0n||
    ![proof.rotationEventDigest,proof.checkpointEventDigest].every(v=>typeof v==='string'&&sha.test(v))||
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
  await client.query('INSERT INTO orio_rotation.rehearsed_rotations VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)',
   [controller,expectedDigest,journal.sequence,gasDigest(after),digest,proof.blockNumber,proof.blockHash,proof.checkpointLogIndex,
    proof.oldAsset,proof.newAsset,proof.oldClaims,proof.newClaims,proof.transactionHash,proof.rotationLogIndex,
    proof.rotationEventDigest,proof.checkpointEventDigest,proof.previousVersion,proof.version,before.currency,proof.companyRecipient]);
  const snapshot:AutonomousAccountingSnapshot={version:after.version,company_units:next.companyUnits,pending_units:'0',
   state:{...initialMonetaryState(asset(next.asset),'autonomous:replacement-generation-1',next.decimals),
    supplyAtoms:after.supplyAtoms,priceUsd36:{numerator:after.priceUsd36,denominator:'1'},reserveMasterUnits:next.reserveUnits,
    roundingUsd36:normalizeRounding(BigInt(after.roundingUsd54)),cycle:after.cycle,phase:phases[Number(after.phase)]!}};
  await client.query('INSERT INTO orio_rotation.economic_frontiers VALUES($1,$2::jsonb,$3::jsonb)',
   [controller,JSON.stringify(snapshot),JSON.stringify({blockNumber:proof.blockNumber,blockHash:proof.blockHash,logIndex:proof.checkpointLogIndex})]);
  await client.query('COMMIT');
  return {journalSequence:String(journal.sequence),financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

/** Local-only close of a proved delivery from the correct old or new book.
 * Does not discover missing claims, fund them, or attest continuous history. */
export async function rehearsePostRotationPayout(pool:Pool,bytes:Buffer,expectedDigest:string){
 const db=disposableDatabase(pool);
 const {status,digest,ledgerPosted,financialExecutionEnabled,...p}=readEvidence(bytes,expectedDigest);
 const w=(key:string,pattern:RegExp)=>typeof p[key]==='string'&&pattern.test(p[key]);
 if(status!=='FINALIZED_BASE_POST_ROTATION_PAYOUT_OBSERVED'||digest!==gasDigest(p)||ledgerPosted!==false||
    financialExecutionEnabled!==false||p.chainId!=='8453'||(p.generation!=='0'&&p.generation!=='1')||
    !['controller','recipient','asset','payoutBook'].every(k=>w(k,address))||
    !w('rotationDigest',sha)||!w('payoutEventDigest',sha)||!['transactionHash','blockHash'].every(k=>w(k,hash))||
    !['blockNumber','logIndex','transferLogIndex','units'].every(k=>w(k,uint))||
    p.units==='0'||BigInt(String(p.transferLogIndex))>=BigInt(String(p.logIndex)))
  throw Error('Invalid exact rotation payout report');
 const ref=(index:unknown)=>'eip155:8453/tx:'+p.transactionHash+'/log:'+index;
 const payoutRef=ref(p.logIndex),denomination='erc20:8453:'+p.asset;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected rotation payout ledger identity');
  const row=(await client.query('SELECT * FROM orio_rotation.rehearsed_rotations WHERE controller=$1 FOR UPDATE',[p.controller])).rows[0];
  const generation=p.generation==='0'?'old':'new';
  if(!row||row.receipt_digest!==p.rotationDigest||row[generation+'_asset']!==p.asset||row[generation+'_book']!==p.payoutBook)
   throw Error('Payout denomination or claim book differs from the committed rotation');
  if(BigInt(String(p.blockNumber))<BigInt(row.rotation_block)||p.blockNumber===row.rotation_block&&
     (p.blockHash!==row.rotation_block_hash||BigInt(String(p.transferLogIndex))<=BigInt(row.rotation_log_index)))
   throw Error('Payout is not after the committed rotation');
  const already=(await client.query('SELECT * FROM orio_rotation.rehearsed_payouts WHERE external_ref=$1',[payoutRef])).rows[0];
  if(already){
   if(already.evidence_sha256!==expectedDigest)throw Error('Conflicting post-rotation payout replay');
   await client.query('COMMIT');
   return {journalSequence:String(already.journal_sequence),asset:p.asset,financialExecutionEnabled:false};
  }
  let updateActive:AutonomousAccountingSnapshot|undefined;
  if(generation==='new'){
   const current=(await client.query('SELECT snapshot,checkpoint FROM orio_rotation.economic_frontiers WHERE controller=$1 FOR UPDATE',[p.controller])).rows[0];
   const position={blockNumber:String(p.blockNumber),logIndex:String(p.transferLogIndex)};
   if(!current||!follows(position,current.checkpoint)||position.blockNumber===current.checkpoint.blockNumber&&p.blockHash!==current.checkpoint.blockHash)
    throw Error('Replacement payout is outside the durable monetary order');
   const left=BigInt(current.snapshot.pending_units)-BigInt(String(p.units));
   if(left<0n)throw Error('Payout exceeds durable replacement claim obligations');
   updateActive={...current.snapshot,pending_units:String(left)};
  }
  const postings=[
   {accountId:rotationAccount(String(p.controller),denomination,'claim_cash'),side:'credit',units:p.units},
   {accountId:rotationAccount(String(p.controller),denomination,'claim_due:'+p.recipient),side:'debit',units:p.units},
  ];
  for(const index of [p.transferLogIndex,p.logIndex])await client.query('INSERT INTO orio_settlement.receipt_claims VALUES($1,$2,$3)',
   [ref(index),'monetary',payoutRef]);
  const journal=(await client.query('SELECT sequence::text FROM orio_ledger.post_journal($1,$2,$3,$4::jsonb)',
   ['rotation-payout:'+gasDigest(payoutRef),payoutRef,'Funded rotation claim delivered in its original denomination',JSON.stringify(postings)])).rows[0];
  await client.query('INSERT INTO orio_rotation.rehearsed_payouts VALUES($1,$2,$3,$4,$5,$6,$7)',
   [payoutRef,p.controller,expectedDigest,journal.sequence,p.payoutEventDigest,p.blockNumber,p.blockHash]);
  if(updateActive)await client.query('UPDATE orio_rotation.economic_frontiers SET snapshot=$2::jsonb,checkpoint=$3::jsonb WHERE controller=$1',
   [p.controller,JSON.stringify(updateActive),JSON.stringify({blockNumber:p.blockNumber,blockHash:p.blockHash,logIndex:p.logIndex})]);
  await client.query('COMMIT');
  return {journalSequence:String(journal.sequence),asset:p.asset,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

/** Execute the admitted monetary proof against the committed replacement
 * frontier. Only disposable scoped PostgreSQL can be mutated. */
export async function rehearseReplacementExecution(pool:Pool,bytes:Buffer,expectedDigest:string){
 const db=disposableDatabase(pool),{status,digest,ledgerPosted,financialExecutionEnabled,...body}=readEvidence(bytes,expectedDigest,512_000);
 const {chainId,controller,rotationDigest,generation,activeAsset,activeBook,assetDecimals,historyEvidence,observedAt}=body;
 const p=chainObject(body.proof) as unknown as AutonomousProof;
 const retired=p.kind==='6'?chainObject(body.retiredFee):null;
 if(status!=='FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED'||digest!==gasDigest(body)||ledgerPosted!==false||
    financialExecutionEnabled!==false||chainId!=='8453'||generation!=='1'||!pinned(controller,address)||
    !pinned(activeAsset,address)||!pinned(activeBook,address)||!pinned(rotationDigest,sha)||
    typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt))||new Date(observedAt).toISOString()!==observedAt||
    !Number.isInteger(assetDecimals)||Number(assetDecimals)<0||Number(assetDecimals)>18||
    !pinned(p.transactionHash,hash)||!pinned(p.blockHash,hash)||!numbered(p.blockNumber)||p.blockNumber==='0'||
    !numbered(p.checkpointLogIndex)||!numbered(p.previousVersion)||!numbered(p.version)||BigInt(p.previousVersion)+1n!==BigInt(p.version)||
    !['0','1','2','3','4','6'].includes(p.kind)||!Array.isArray(p.receiptIndexes)||p.receiptIndexes.length>512||
    !Array.isArray(p.allocations)||p.allocations.length>64||!Array.isArray(historyEvidence)||historyEvidence.length>65||
    !p.receiptIndexes.includes(p.checkpointLogIndex)||new Set(p.receiptIndexes).size!==p.receiptIndexes.length||
    p.receiptIndexes.some(index=>!numbered(index)||BigInt(index)>BigInt(p.checkpointLogIndex))||
    (retired?Object.keys(retired).length!==3||!pinned(retired.asset,address)||!pinned(retired.recipient,address)||
      !numbered(retired.units)||retired.units==='0'||p.allocations.length!==0||p.companyWithdrawal!==null||p.masterUsd36!=='0'||
      p.receiptIndexes.length!==5||!pinned(p.operationId,hash)||BigInt(p.operationId)!==BigInt(p.version):body.retiredFee!==undefined))
  throw Error('Invalid exact replacement execution report');
 const history=historyEvidence.map(chainObject),seen=new Set();
 for(const item of history){
  const i=item.logIndex,checkpoint=i===p.checkpointLogIndex;
  if(!numbered(i)||!p.receiptIndexes.includes(i)||seen.has(i)||!pinned(item.address,address)||
    !pinned(item.eventDigest,sha)||item.kind!==(checkpoint?'CHECKPOINT_'+p.kind:'Transfer'))
   throw Error('Invalid replacement execution history witness');
  seen.add(i);
 }
 if(!seen.has(p.checkpointLogIndex)||history.length!==p.allocations.length+1)
  throw Error('Expected all replacement mint/burn and checkpoint history witnesses');
 const ref=(index:string)=>'eip155:8453/tx:'+p.transactionHash+'/log:'+index,checkpointRef=ref(p.checkpointLogIndex);
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query('SELECT current_database() AS db, session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected replacement execution database identity');
  const scope=(await client.query('SELECT * FROM orio_rotation.rehearsed_rotations WHERE controller=$1 FOR UPDATE',[controller])).rows[0];
  if(!scope||scope.receipt_digest!==rotationDigest||scope.new_asset!==activeAsset||scope.new_book!==activeBook||
     (retired&&(retired.asset!==scope.old_asset||retired.recipient!==scope.company_recipient))||
     (p.companyWithdrawal&&p.companyWithdrawal.recipient!==scope.company_recipient)||
     history.some(row=>row.address!==(row.kind==='Transfer'?scope.currency:controller)))
   throw Error('Replacement execution custody or token identity differs');
  const previous=(await client.query('SELECT * FROM orio_rotation.rehearsed_executions WHERE controller=$1 AND version=$2',
   [controller,p.version])).rows[0];
  if(previous){
   if(previous.evidence_sha256!==expectedDigest||previous.external_ref!==checkpointRef)throw Error('Conflicting replacement execution replay');
   await client.query('COMMIT');
   return {version:p.version,journalSequence:previous.journal_sequence as string|null,financialExecutionEnabled:false};
  }
  const current=(await client.query('SELECT * FROM orio_rotation.economic_frontiers WHERE controller=$1 FOR UPDATE',[controller])).rows[0];
  const from:AutonomousAccountingSnapshot=current?.snapshot;
  if(!from||from.version!==p.previousVersion||from.state.masterDecimals!==assetDecimals||
     p.blockNumber===current.checkpoint.blockNumber&&p.blockHash!==current.checkpoint.blockHash||
     p.receiptIndexes.some(logIndex=>!follows({blockNumber:p.blockNumber,logIndex},current.checkpoint)))
   throw Error('Missing prior replacement version or ordered checkpoint');
  await client.query('SELECT event_hash FROM orio_ledger.chain_head WHERE singleton FOR UPDATE');
  const asset='erc20:8453:'+activeAsset,currency='erc20:8453:'+scope.currency;
  const reconcile=async(value:AutonomousAccountingSnapshot)=>{
   for(const [denomination,label,units] of [[asset,'reserve_cash',value.state.reserveMasterUnits],[asset,'backing',value.state.reserveMasterUnits],
    [asset,'company_cash',value.company_units],[asset,'claim_cash',value.pending_units],[currency,'issuance',value.state.supplyAtoms]]){
    const account=rotationAccount(controller,denomination!,label!);
    const actual=(await client.query('SELECT units::text FROM orio_ledger.balances WHERE id=$1',[account])).rows[0]?.units??'0';
    if(actual!==units)throw Error('Replacement execution ledger mismatch: '+label);
   }
  };
  await reconcile(from);
  const totals=new Map<string,{asset:string;normal:Side;net:bigint}>();
  const post:AutonomousJournalSink=(label,token,normal,side,amount)=>{
   if(amount===0n)return;
   const denomination=typeof token==='string'?token:token?currency:asset;
   const account=rotationAccount(controller,denomination,label),prior=totals.get(account);
   if(amount<0n||prior&&prior.normal!==normal)throw Error('Invalid replacement posting');
   totals.set(account,{asset:denomination,normal,net:(prior?.net??0n)+(side==='debit'?amount:-amount)});
  };
  const next=applyAutonomousExecution(from,p,post,observedAt);
  if(retired){
   const denomination='erc20:8453:'+scope.old_asset;
   const oldCash=rotationAccount(controller,denomination,'company_cash');
   const balance=async()=>(await client.query('SELECT units::text FROM orio_ledger.balances WHERE id=$1',[oldCash])).rows[0]?.units??'0';
   const qty=BigInt(String(retired.units)),balanceBefore=BigInt(await balance());
   if(balanceBefore<qty)throw Error('Insufficient retired company cash');
   totals.set(oldCash,{asset:denomination,normal:'debit',net:-qty});
   totals.set(rotationAccount(controller,denomination,'company_distributions'),{asset:denomination,normal:'debit',net:qty});
  }
  const postings:Posting[]=[];
  for(const [id,entry] of totals){
   if(entry.net===0n)continue;
   await client.query('SELECT orio_ledger.create_account($1,$2,$3,false)',[id,entry.asset,entry.normal]);
   postings.push({accountId:id,side:entry.net>0n?'debit':'credit',units:String(entry.net>0n?entry.net:-entry.net)});
  }
  for(const index of p.receiptIndexes)await client.query('INSERT INTO orio_settlement.receipt_claims VALUES($1,$2,$3)',
   [ref(index),'monetary',checkpointRef]);
  const sequence=postings.length?(await client.query('SELECT sequence::text FROM orio_ledger.post_journal($1,$2,$3,$4::jsonb)',
   ['replacement:'+gasDigest(checkpointRef),checkpointRef,'Verified replacement asset monetary checkpoint',JSON.stringify(postings)])).rows[0].sequence:null;
  await reconcile(next);
  await client.query('INSERT INTO orio_rotation.rehearsed_executions VALUES($1,$2,$3,$4,$5)',[controller,p.version,checkpointRef,expectedDigest,sequence]);
  for(const row of history)await client.query('INSERT INTO orio_rotation.execution_history VALUES($1,$2,$3,$4,$5,$6,$7)',
   [ref(String(row.logIndex)),checkpointRef,row.address,row.kind,row.eventDigest,p.blockNumber,p.blockHash]);
  await client.query('UPDATE orio_rotation.economic_frontiers SET snapshot=$2::jsonb,checkpoint=$3::jsonb WHERE controller=$1',
   [controller,JSON.stringify(next),JSON.stringify({blockNumber:p.blockNumber,blockHash:p.blockHash,logIndex:p.checkpointLogIndex})]);
  await client.query('COMMIT');
  return {version:p.version,journalSequence:sequence as string|null,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

const maxLog=(1n<<256n)-1n;
const numbered=(v:unknown):v is string=>typeof v==='string'&&uint.test(v)&&BigInt(v)<=maxLog;
const pinned=(v:unknown,pattern:RegExp):v is string=>typeof v==='string'&&pattern.test(v);
function rotationCursor(value:unknown){
 const c=chainObject(value);
 const {blockNumber,blockHash,logIndex,generation,version}=c;
 if(Object.keys(c).length!==5||!numbered(blockNumber)||blockNumber==='0'||!pinned(blockHash,hash)||
    (logIndex!=='-1'&&!numbered(logIndex))||!numbered(version)||(generation!=='0'&&generation!=='1'))
  throw Error('Invalid durable rotation cursor');
 return {blockNumber,blockHash,logIndex,generation,version};
}
const follows=(x:{blockNumber:string;logIndex:string},y:{blockNumber:string;logIndex:string})=>
 BigInt(x.blockNumber)>BigInt(y.blockNumber)||x.blockNumber===y.blockNumber&&BigInt(x.logIndex)>BigInt(y.logIndex);

/** Direct post-rotation wallet transfer, never a mint, burn or gas charge. */
export async function rehearsePostRotationTransfer(pool:Pool,bytes:Buffer,expectedDigest:string){
 const db=disposableDatabase(pool),{status,digest,ledgerPosted,financialExecutionEnabled,...proof}=readEvidence(bytes,expectedDigest);
 const {chainId,controller,currency,rotationDigest,generation,transactionHash,blockHash,blockNumber,logIndex,sender,recipient,units,transferEventDigest}=proof;
 if(status!=='FINALIZED_BASE_ROTATION_TRANSFER_OBSERVED'||digest!==gasDigest(proof)||ledgerPosted!==false||
    financialExecutionEnabled!==false||Object.keys(proof).length!==13||chainId!=='8453'||generation!=='1'||
    ![controller,currency,sender,recipient].every(v=>pinned(v,address)&&BigInt(v)>0n)||
    !pinned(rotationDigest,sha)||!pinned(transferEventDigest,sha)||!pinned(transactionHash,hash)||!pinned(blockHash,hash)||
    !numbered(blockNumber)||!numbered(logIndex)||!numbered(units))throw Error('Invalid exact ordinary rotation transfer');
 const ref='eip155:8453/tx:'+transactionHash+'/log:'+logIndex,neutral=sender===recipient||units==='0';
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected rotation transfer ledger identity');
  const r=(await client.query('SELECT * FROM orio_rotation.rehearsed_rotations WHERE controller=$1 FOR UPDATE',[controller])).rows[0];
  if(!r||r.receipt_digest!==rotationDigest||r.currency!==currency)throw Error('Transfer currency or rotation identity differs');
  if(!follows({blockNumber,logIndex},{blockNumber:r.rotation_block,logIndex:r.rotation_log_index})||
     blockNumber===r.rotation_block&&blockHash!==r.rotation_block_hash)
   throw Error('Transfer is not after the committed rotation');
  const prior=(await client.query('SELECT * FROM orio_rotation.rehearsed_transfers WHERE external_ref=$1',[ref])).rows[0];
  if(prior){
   if(prior.evidence_sha256!==expectedDigest)throw Error('Conflicting ordinary transfer replay');
   await client.query('COMMIT');
   return {journalSequence:prior.journal_sequence as string|null,neutral,financialExecutionEnabled:false};
  }
  await client.query('INSERT INTO orio_settlement.receipt_claims VALUES($1,$2,$3)',[ref,'monetary',ref]);
  let sequence:string|null=null;
  const asset='erc20:8453:'+currency,source=rotationAccount(String(controller),asset,'wallet:'+sender);
  if(!neutral){
   const target=rotationAccount(String(controller),asset,'wallet:'+recipient);
   await client.query('SELECT orio_ledger.create_account($1,$2,$3,false)',[target,asset,'credit']);
   const postings=[{accountId:source,side:'debit',units},{accountId:target,side:'credit',units}];
   sequence=(await client.query('SELECT sequence::text FROM orio_ledger.post_journal($1,$2,$3,$4::jsonb)',
    ['rotation-transfer:'+gasDigest(ref),ref,'Ordinary ORIO ownership transfer; no monetary or gas fee',JSON.stringify(postings)])).rows[0].sequence;
  }else if(units!=='0'){
   const priorBalance=(await client.query('SELECT units::text FROM orio_ledger.balances WHERE id=$1',[source])).rows[0];
   if(BigInt(priorBalance?.units??'0')<BigInt(units))throw Error('Insufficient backed wallet balance for self-transfer');
  }
  await client.query('INSERT INTO orio_rotation.rehearsed_transfers VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
   [ref,controller,expectedDigest,transferEventDigest,blockNumber,blockHash,neutral,sequence]);
  await client.query('COMMIT');
  return {journalSequence:sequence,neutral,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

function readRotationWindow(bytes:Buffer,expectedDigest:string){
 const {status,digest,cursorPersisted,ledgerPosted,financialExecutionEnabled,...body}=
  readEvidence(bytes,expectedDigest,512_000);
 const {controller,chainId,rotationDigest,events}=body;
 const cursor=rotationCursor(body.cursor),through=rotationCursor(body.through);
 if(status!=='BOUNDED_BASE_ROTATION_HISTORY_OBSERVED'||[cursorPersisted,ledgerPosted,financialExecutionEnabled].some(v=>v!==false)||
    digest!==gasDigest(body)||Object.keys(body).length!==6||chainId!=='8453'||!pinned(controller,address)||
    !pinned(rotationDigest,sha)||!Array.isArray(events)||events.length>512||
    !follows(through,cursor)||BigInt(through.blockNumber)-BigInt(cursor.blockNumber)>=200n||
    through.logIndex!==String(maxLog)||cursor.blockNumber===through.blockNumber&&cursor.blockHash!==through.blockHash)
  throw Error('Invalid exact rotation history window');
 return {controller,rotationDigest,cursor,through,events};
}

/** Complete one independently verified window only after each raw event has a
 * matching durable consumer journal. Unsupported event types stop the cursor. */
export async function rehearseAdvanceRotationHistory(pool:Pool,bytes:Buffer,expectedDigest:string){
 const db=disposableDatabase(pool),{controller,rotationDigest,cursor,through,events}=readRotationWindow(bytes,expectedDigest);
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const identity=(await client.query('SELECT current_database() AS db,session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected rotation history ledger identity');
  const live=(await client.query('SELECT frontier FROM orio_rotation.history_cursors WHERE controller=$1 FOR UPDATE',[controller])).rows[0];
  const rotation=(await client.query('SELECT * FROM orio_rotation.rehearsed_rotations WHERE controller=$1',[controller])).rows[0];
  if(!live||!rotation||rotation.receipt_digest!==rotationDigest)throw Error('Missing committed rotation and cursor');
  const priorCursorDigest=gasDigest(cursor);
  const completed=(await client.query('SELECT * FROM orio_rotation.history_windows WHERE controller=$1 AND start_digest=$2',
   [controller,priorCursorDigest])).rows[0];
  const result={through,cursorPersisted:true,financialExecutionEnabled:false};
  if(completed){
   if(completed.evidence_sha256!==expectedDigest||gasDigest(completed.endpoint)!==gasDigest(through))
    throw Error('Conflicting exact rotation window replay');
   await client.query('COMMIT');return result;
  }
  if(gasDigest(live.frontier)!==priorCursorDigest)throw Error('Observation does not start at the durable rotation cursor');
  let last={blockNumber:cursor.blockNumber,logIndex:cursor.logIndex,blockHash:cursor.blockHash};
  let generation:string=cursor.generation,version=BigInt(cursor.version),pendingExecution:string|undefined,pendingWitnesses=0;
  for(const raw of events){
   const row=chainObject(raw),{blockNumber,logIndex,blockHash,transactionHash,address:source,eventDigest,kind}=row;
   if(!numbered(blockNumber)||!numbered(logIndex)||!pinned(blockHash,hash)||!pinned(transactionHash,hash)||
      !pinned(eventDigest,sha)||!pinned(source,address)||!follows({blockNumber,logIndex},last)||
      BigInt(blockNumber)>BigInt(through.blockNumber)||blockNumber===through.blockNumber&&blockHash!==through.blockHash||
      last.blockNumber===blockNumber&&last.blockHash!==blockHash)
    throw Error('History event is out of the admitted order or block');
   const ref='eip155:8453/tx:'+transactionHash+'/log:'+logIndex;
   const consumer=(await client.query('SELECT consumer, operation_id FROM orio_settlement.receipt_claims WHERE external_ref=$1',[ref])).rows[0];
   if(consumer?.consumer!=='monetary')throw Error('History event has no committed monetary receipt consumer');
   if(kind==='MasterReplaced'||kind==='CHECKPOINT_5'){
    const checkpoint=kind==='CHECKPOINT_5';
    if(generation!=='0'||source!==controller||row.generation!==(checkpoint?'1':'0')||String(version)!==rotation.prior_version||
       transactionHash!==rotation.rotation_transaction||blockNumber!==rotation.rotation_block||blockHash!==rotation.rotation_block_hash||
       (checkpoint?logIndex!==rotation.rotation_log_index||eventDigest!==rotation.checkpoint_event_digest:
        logIndex!==rotation.activation_event_index||eventDigest!==rotation.rotation_event_digest))
     throw Error('History rotation event differs from committed journal');
    const r=(await client.query('SELECT sequence::text FROM orio_ledger.journals WHERE external_ref=$1',[consumer.operation_id])).rows[0];
    if(r?.sequence!==String(rotation.journal_sequence))throw Error('Wrong history consumer journal');
    if(checkpoint){generation='1';version=BigInt(rotation.next_version);}
   }else if(kind==='PayoutClaimed'){
    if((row.generation!=='0'&&row.generation!=='1')||generation==='0'&&row.generation==='1'||
       source!==rotation[row.generation==='0'?'old_book':'new_book']||consumer.operation_id!==ref)
     throw Error('History payout generation or claimant differs');
    const p=(await client.query('SELECT * FROM orio_rotation.rehearsed_payouts WHERE external_ref=$1',[ref])).rows[0];
    if(!p||p.controller!==controller||p.event_digest!==eventDigest||p.event_block!==blockNumber||p.event_block_hash!==blockHash)
     throw Error('History payout differs from committed journal');
   }else if(kind==='Transfer'||typeof kind==='string'&&/^CHECKPOINT_(?:[0-4]|6)$/.test(kind)){
    const t=(await client.query('SELECT * FROM orio_rotation.rehearsed_transfers WHERE external_ref=$1',[ref])).rows[0];
    if(generation!=='1'||row.generation!=='1')throw Error('History ownership or execution predates rotation');
    if(t){
     if(kind!=='Transfer'||source!==rotation.currency||consumer.operation_id!==ref||pendingExecution||
        t.controller!==controller||t.event_digest!==eventDigest||t.event_block!==blockNumber||t.event_block_hash!==blockHash)
      throw Error('History transfer differs from committed ownership evidence');
    }else{
     const h=(await client.query(`SELECT h.*,e.controller,e.version FROM orio_rotation.execution_history h
       JOIN orio_rotation.rehearsed_executions e ON e.external_ref=h.execution_ref WHERE h.external_ref=$1`,[ref])).rows[0];
     if(!h||h.controller!==controller||h.kind!==kind||h.source_address!==source||h.event_digest!==eventDigest||
        h.event_block!==blockNumber||h.event_block_hash!==blockHash||h.version!==String(version+1n)||
        consumer.operation_id!==h.execution_ref||pendingExecution&&pendingExecution!==h.execution_ref)
      throw Error('History event differs from committed replacement execution');
     if(kind==='Transfer'){pendingExecution=h.execution_ref;pendingWitnesses++;}
     else{
      if(ref!==h.execution_ref)throw Error('History checkpoint reference differs');
      const expected=(await client.query(`SELECT count(*)::text AS n FROM orio_rotation.execution_history
       WHERE execution_ref=$1 AND kind='Transfer'`,[h.execution_ref])).rows[0];
      if(String(pendingWitnesses)!==expected?.n)throw Error('History window omits a committed mint or burn');
      version=BigInt(h.version);pendingExecution=undefined;pendingWitnesses=0;
     }
    }
   }else throw Error('History event has no supported rotation journal adapter');
   last={blockNumber,logIndex,blockHash};
  }
  if(pendingExecution||generation!==through.generation||String(version)!==through.version||
     BigInt(through.blockNumber)>=BigInt(rotation.rotation_block)&&generation!=='1')
   throw Error('Rotation window endpoint does not reconcile to committed events');
  await client.query('INSERT INTO orio_rotation.history_windows VALUES($1,$2,$3,$4::jsonb)',
   [controller,priorCursorDigest,expectedDigest,JSON.stringify(through)]);
  await client.query('UPDATE orio_rotation.history_cursors SET frontier=$2::jsonb WHERE controller=$1',
   [controller,JSON.stringify(through)]);
  await client.query('COMMIT');
  return result;
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

type ReplayKind='rotation'|'payout'|'transfer'|'execution';
type ReplayRequest={kind:ReplayKind;transactionHash:string;logIndex:string;generation:string};
type PinnedReport={bytes:Buffer;sha256:string};

/** One bounded, resumable local sequence. The application supplies independently
 * observed reports, not booleans or caller data. Individual journals may commit
 * before a crash; the frontier never advances over unconsumed evidence. */
export async function rehearseReplayRotationWindow(pool:Pool,history:PinnedReport,
 resolve:(request:Readonly<ReplayRequest>)=>Promise<PinnedReport>){
 const db=disposableDatabase(pool);
 // Copy bytes once: the same evidence is checked by both the driver and closer.
 const historyBytes=Buffer.from(history.bytes),historySha=history.sha256;
 const {controller,rotationDigest,cursor,through,events}=readRotationWindow(historyBytes,historySha);
 const groups:{tx:string;rows:Record<string,unknown>[]}[]=[];
 const seenTransactions=new Set<string>();
 let last=cursor;
 for(const value of events){
  const r=chainObject(value),{blockNumber,logIndex,blockHash,transactionHash,address:source,eventDigest}=r;
  if(!numbered(blockNumber)||!numbered(logIndex)||!pinned(blockHash,hash)||!pinned(transactionHash,hash)||
     !pinned(source,address)||!pinned(eventDigest,sha)||!follows({blockNumber,logIndex},last)||
     BigInt(blockNumber)>BigInt(through.blockNumber)||last.blockNumber===blockNumber&&last.blockHash!==blockHash||
     blockNumber===through.blockNumber&&blockHash!==through.blockHash)
   throw Error('Replay events are not in the exact admitted window order');
  last={...last,blockNumber,logIndex,blockHash};
  if(groups.at(-1)?.tx===transactionHash)groups.at(-1)!.rows.push(r);
  else{
   if(seenTransactions.has(transactionHash))throw Error('Noncontiguous rotation replay transaction');
   seenTransactions.add(transactionHash);groups.push({tx:transactionHash,rows:[r]});
  }
 }
 const jobs=groups.map(({tx,rows})=>{
  const end=rows.at(-1)!,kind=end.kind;
  let action:ReplayKind;
  if(kind==='CHECKPOINT_5'&&rows.length<=2&&rows.slice(0,-1).every(r=>r.kind==='MasterReplaced'))action='rotation';
  else if(typeof kind==='string'&&/^CHECKPOINT_(?:[0-4]|6)$/.test(kind)&&rows.slice(0,-1).every(r=>r.kind==='Transfer'))action='execution';
  else if(rows.length===1&&kind==='PayoutClaimed')action='payout';
  else if(rows.length===1&&kind==='Transfer')action='transfer';
  else throw Error('No exact isolated importer for the observed transaction');
  if(end.generation!=='0'&&end.generation!=='1')throw Error('Invalid replay generation');
  return {request:{kind:action,transactionHash:tx,logIndex:String(end.logIndex),generation:end.generation},rows};
 });
 const lock=await pool.connect();
 // Separate clients run the individual journal transactions under this session lock.
 if(pool.options.max===1){lock.release();throw Error('Local replay requires a separate journal connection');}
 let held=false,discard=false;
 try{
  const identity=(await lock.query('SELECT current_database() AS db, session_user AS role')).rows[0];
  if(identity?.db!==db||identity.role!=='postgres')throw Error('Unexpected local rotation replay database identity');
  held=(await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1,61835)) AS locked',[controller])).rows[0]?.locked===true;
  if(!held)throw Error('Another replay is already running for this controller');
  const startDigest=gasDigest(cursor);
  const prior=(await lock.query('SELECT evidence_sha256 FROM orio_rotation.history_windows WHERE controller=$1 AND start_digest=$2',
   [controller,startDigest])).rows[0];
  if(prior){
   if(prior.evidence_sha256!==historySha)throw Error('A different replay already closed this cursor window');
   return {...await rehearseAdvanceRotationHistory(pool,historyBytes,historySha),verifiedReports:0,resumed:true};
  }
  const frontier=(await lock.query('SELECT frontier FROM orio_rotation.history_cursors WHERE controller=$1',[controller])).rows[0];
  if(!frontier||gasDigest(frontier.frontier)!==startDigest)throw Error('Replay does not start at the durable history cursor');
  let total=0;
  const staged=[];
  for(const {request,rows} of jobs){
   const source=await resolve(Object.freeze({...request}));
   const report=Buffer.from(source.bytes);
   const body=readEvidence(report,source.sha256,512_000);
   total+=report.length;
   if(total>16_000_000)throw Error('Rotation replay report set exceeds bounded staging');
   const p=request.kind==='rotation'?chainObject(body.receipt):request.kind==='execution'?chainObject(body.proof):body;
   if(p.transactionHash!==request.transactionHash||
      (p.logIndex??p.checkpointLogIndex)!==request.logIndex||
      (request.kind==='rotation'?p.controller:body.controller)!==controller||
      (request.kind==='rotation'?p.digest:body.rotationDigest)!==rotationDigest||
      (request.kind!=='rotation'&&body.generation!==request.generation))
    throw Error('Resolved report differs from the verified replay transaction');
   for(const row of rows){
    let expected:unknown;
    if(request.kind==='rotation')expected=row.kind==='MasterReplaced'?p.rotationEventDigest:p.checkpointEventDigest;
    if(request.kind==='payout')expected=p.payoutEventDigest;
    if(request.kind==='transfer')expected=p.transferEventDigest;
    if(request.kind==='execution'&&Array.isArray(body.historyEvidence))
     expected=body.historyEvidence.map(chainObject).find(h=>h.logIndex===row.logIndex&&h.kind===row.kind&&h.address===row.address)?.eventDigest;
    if(expected!==row.eventDigest||p.blockHash!==row.blockHash||p.blockNumber!==row.blockNumber)
     throw Error('Resolved report omits the exact replay event witness');
   }
   staged.push({kind:request.kind,report,sha:source.sha256});
  }
  const writers={rotation:rehearseBaseRotationJournal,payout:rehearsePostRotationPayout,
   transfer:rehearsePostRotationTransfer,execution:rehearseReplacementExecution};
  for(const {kind,report,sha} of staged)await writers[kind](pool,report,sha);
  return {...await rehearseAdvanceRotationHistory(pool,historyBytes,historySha),verifiedReports:staged.length,resumed:false};
 }finally{
  if(held){
   try{discard=(await lock.query('SELECT pg_advisory_unlock(hashtextextended($1,61835)) AS unlocked',[controller])).rows[0]?.unlocked!==true;}
   catch{discard=true;}
  }
  lock.release(discard);
 }
}
