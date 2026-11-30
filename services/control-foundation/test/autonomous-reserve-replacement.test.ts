import assert from 'node:assert/strict';
import test from 'node:test';
import {assessAutonomousReserveReplacement} from '../src/autonomous-reserve-replacement.ts';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {Pool} from 'pg';
import {rehearseBaseRotationJournal,rehearsePostRotationPayout,rehearsePostRotationTransfer,
 rehearseAdvanceRotationHistory,rehearseReplayRotationWindow,rotationAccount} from '../src/base-rotation-accounting.ts';
import {rehearseReplacementExecution} from '../src/base-rotation-accounting.ts';
import {planPurchaseEpoch,planRedemptionEpoch} from '../src/monetary-engine.ts';
import type {AutonomousAccountingSnapshot} from '../src/autonomous-accounting.ts';
import {ControlLedger} from '../src/ledger.ts';
import type {Posting,Side} from '../src/ledger.ts';
import {gasDigest} from '../src/gas-policy.ts';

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

test('atomic local rotation records exact reserve legs, memo loss, and seven consumed log identities once',
 {skip:!process.env.ORIO_TEST_DATABASE_URL},async()=>{
 const rootUrl=new URL(process.env.ORIO_TEST_DATABASE_URL!);
 if(!['127.0.0.1','localhost'].includes(rootUrl.hostname)||rootUrl.pathname!=='/orio_test')throw Error('Isolated posture required');
 const root=new Pool({connectionString:rootUrl.href}),name='orio_test_rotation_'+randomUUID().replaceAll('-','');
 const user=name+'_rt';
 let pool:Pool|undefined,created=false;
 try{
  await root.query('CREATE DATABASE '+name);created=true;
  rootUrl.pathname='/'+name;pool=new Pool({connectionString:rootUrl.href});
  const base=new URL('../migrations/',import.meta.url);
  for(const sql of (await readdir(base)).filter(n=>Number(n.slice(0,3))<=12).sort())
   await pool.query((await readFile(new URL(sql,base),'utf8')).replaceAll('orio_ledger_runtime',user));
  await pool.query(await readFile(new URL('../pending-migrations/031_base_rotation_rehearsal.sql',import.meta.url),'utf8'));
  const ledger=new ControlLedger(pool),input=fixture();
  const {before,after}=input,summary=assessAutonomousReserveReplacement(input),key=before.controller,recipient=address(12);
  const entries:Posting[]=[];
  const account=async(denomination:string,label:string,normalSide:Side,units:string)=>{
   const asset='erc20:8453:'+denomination,id=rotationAccount(key,asset,label);
   await ledger.createAccount({id,asset,normalSide,allowNegative:false});entries.push({accountId:id,side:normalSide,units});
  };
  for(const [denomination,label,normal,units] of [
   [master,'reserve_cash','debit','10000000'],[master,'backing','credit','10000000'],
   [master,'company_cash','debit','100'],[master,'company_revenue','credit','100'],
   [replacement,'company_cash','debit','410'],[replacement,'company_revenue','credit','410'],
   [master,'claim_cash','debit','420'],[master,'claim_due:'+recipient,'credit','420'],
   [before.currency,'issuance','debit',before.supplyAtoms],[before.currency,'wallet:'+recipient,'credit',before.supplyAtoms],
  ] as const)await account(denomination,label,normal,units);
  const head=await ledger.post({idempotencyKey:'seed',externalRef:'synthetic-prior',description:'Synthetic admitted prior state',postings:entries});
  await pool.query('INSERT INTO orio_rotation.prior_checkpoints VALUES($1,$2,$3)',[key,gasDigest(before),head.eventHash]);
  const facts={chainId:'8453',controller:key,companyRecipient:address(21),transactionHash:input.receiptHash,blockNumber:'3',blockHash:'0x'+'a'.repeat(64),
   startLogIndex:'1',transferLogIndices:['2','3','4'],
   rotationEventDigest:'b'.repeat(64),checkpointEventDigest:'c'.repeat(64),
   routeLogIndex:'5',rotationLogIndex:'6',checkpointLogIndex:'7',oldAsset:master,newAsset:replacement,
   previousVersion:before.version,version:after.version,supplyAtoms:after.supplyAtoms,referencePriceUsd36:after.priceUsd36,
   roundingUsd54:after.roundingUsd54,cycle:after.cycle,phase:after.phase,outgoing:before.reserves[0]!.reserveUnits,
   received:after.reserves[1]!.reserveUnits,priorValueUsd54:summary.previousValueUsd54,replacementValueUsd54:summary.replacementValueUsd54,
   oldClaims:before.claims[0]!.payoutContract,newClaims:after.claims[1]!.payoutContract,activeCompanyUnits:'410'};
  const apply=async(payload=facts)=>{
   const bytes=Buffer.from(JSON.stringify({before,after,receipt:{...payload,digest:gasDigest(payload),
    status:'FINALIZED_BASE_ROTATION_RECEIPT_OBSERVED',ledgerPosted:false,financialExecutionEnabled:false}}));
   return rehearseBaseRotationJournal(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  await assert.rejects(apply({...facts,previousVersion:'5'}),/prior and replacement state/);
  await pool.query(`CREATE FUNCTION public.stop_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic final rotation failure'; END $$;
    CREATE TRIGGER stop_rotation BEFORE INSERT ON orio_rotation.rehearsed_rotations
    FOR EACH ROW EXECUTE FUNCTION public.stop_rotation()`);
  await assert.rejects(apply(),/synthetic final rotation failure/);
  assert.deepEqual((await ledger.verify()).head,{sequence:head.sequence,eventHash:head.eventHash});
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'0');
  await pool.query('DROP TRIGGER stop_rotation ON orio_rotation.rehearsed_rotations');
  const replies=await Promise.all([apply(),apply()]);
  assert.deepEqual(replies,[{journalSequence:'2',financialExecutionEnabled:false},{journalSequence:'2',financialExecutionEnabled:false}]);
  const balances=new Map((await ledger.balances()).map(row=>[row.id,row.units]));
  const amount=(asset:string,label:string)=>balances.get(rotationAccount(key,asset,label));
  assert.equal(amount('erc20:8453:'+master,'reserve_cash'),'0');
  assert.equal(amount('erc20:8453:'+replacement,'reserve_cash'),after.reserves[1]!.reserveUnits);
  assert.equal(amount('erc20:8453:'+master,'claim_cash'),'420');
  assert.equal(amount('erc20:8453:'+master,'company_cash'),'100');
  assert.equal(amount('USD54_ROTATION_MEMO','rotation_loss'),String(4n*10n**53n));
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'7');
  assert.equal((await ledger.verify()).ok,true);
  await assert.rejects(apply({...facts,checkpointLogIndex:'8'}),/Conflicting rotation receipt replay/);
  const oldDelivery={chainId:'8453',controller:key,rotationDigest:gasDigest(facts),generation:'0',asset:master,
   payoutBook:facts.oldClaims,transactionHash:'0x'+'9'.repeat(64),blockNumber:'3',blockHash:facts.blockHash,
   logIndex:'9',transferLogIndex:'8',recipient,units:'420',payoutEventDigest:'e'.repeat(64)};
  const pay=async(p=oldDelivery)=>{
   const bytes=Buffer.from(JSON.stringify({...p,digest:gasDigest(p),status:'FINALIZED_BASE_POST_ROTATION_PAYOUT_OBSERVED',
    ledgerPosted:false,financialExecutionEnabled:false}));
   return rehearsePostRotationPayout(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  await assert.rejects(pay({...oldDelivery,asset:replacement}),/committed rotation/);
  await assert.rejects(pay({...oldDelivery,logIndex:'7',transferLogIndex:'6'}),/not after/);
  await assert.rejects(pay({...oldDelivery,units:'421'}),/Insufficient/);
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'7');
  const cursor={blockNumber:'3',blockHash:facts.blockHash,logIndex:'0',generation:'0',version:before.version};
  const through={...cursor,logIndex:String((1n<<256n)-1n),generation:'1',version:after.version};
  const event=(kind:string,generation:string,address:string,logIndex:string,eventDigest:string,transactionHash= facts.transactionHash)=>
   ({kind,generation,address,logIndex,eventDigest,transactionHash,blockNumber:'3',blockHash:facts.blockHash});
  const send={chainId:'8453',controller:key,currency:before.currency,rotationDigest:gasDigest(facts),generation:'1',
   transactionHash:'0x'+'1'.repeat(64),blockHash:facts.blockHash,blockNumber:'3',logIndex:'10',sender:recipient,recipient:address(13),
   units:'17',transferEventDigest:'8'.repeat(64)};
  const neutral={...send,transactionHash:'0x'+'2'.repeat(64),logIndex:'11',units:'0',transferEventDigest:'7'.repeat(64)};
  const events=[event('MasterReplaced','0',key,'6',facts.rotationEventDigest),
   event('CHECKPOINT_5','1',key,'7',facts.checkpointEventDigest),
   event('PayoutClaimed','0',facts.oldClaims,'9',oldDelivery.payoutEventDigest,oldDelivery.transactionHash),
   event('Transfer','1',before.currency,'10',send.transferEventDigest,send.transactionHash),
   event('Transfer','1',before.currency,'11',neutral.transferEventDigest,neutral.transactionHash)];
  await pool.query('INSERT INTO orio_rotation.history_cursors VALUES($1,$2::jsonb)',[key,JSON.stringify(cursor)]);
  const advance=async(rows=events)=>{
   const history={chainId:'8453',controller:key,cursor,through,rotationDigest:gasDigest(facts),events:rows};
   const bytes=Buffer.from(JSON.stringify({...history,digest:gasDigest(history),status:'BOUNDED_BASE_ROTATION_HISTORY_OBSERVED',
    cursorPersisted:false,ledgerPosted:false,financialExecutionEnabled:false}));
   return rehearseAdvanceRotationHistory(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  await assert.rejects(advance(),/no committed monetary receipt consumer/);
  assert.deepEqual((await pool.query('SELECT frontier FROM orio_rotation.history_cursors')).rows[0].frontier,cursor);
  const closes=await Promise.all([pay(),pay()]);
  assert.deepEqual(closes,[{journalSequence:'3',asset:master,financialExecutionEnabled:false},
   {journalSequence:'3',asset:master,financialExecutionEnabled:false}]);
  await assert.rejects(pay({...oldDelivery,units:'419'}),/Conflicting/);
  const final=new Map((await ledger.balances()).map(a=>[a.id,a.units]));
  assert.equal(final.get(rotationAccount(key,'erc20:8453:'+master,'claim_cash')),'0');
  assert.equal(final.get(rotationAccount(key,'erc20:8453:'+replacement,'reserve_cash')),after.reserves[1]!.reserveUnits);
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'9');
  const move=async(p=send)=>{
   const bytes=Buffer.from(JSON.stringify({...p,digest:gasDigest(p),status:'FINALIZED_BASE_ROTATION_TRANSFER_OBSERVED',
    ledgerPosted:false,financialExecutionEnabled:false}));
   return rehearsePostRotationTransfer(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  await assert.rejects(move({...send,units:String(BigInt(before.supplyAtoms)+1n)}),/Insufficient/);
  await assert.rejects(move({...send,sender:address(0)}),/Invalid exact ordinary/);
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'9');
  const booked=await Promise.all([move(),move()]);
  assert.deepEqual(booked,[{journalSequence:'4',neutral:false,financialExecutionEnabled:false},
   {journalSequence:'4',neutral:false,financialExecutionEnabled:false}]);
  assert.deepEqual(await move(neutral),{journalSequence:null,neutral:true,financialExecutionEnabled:false});
  const afterTransfer=new Map((await ledger.balances()).map(row=>[row.id,row.units]));
  const denom='erc20:8453:'+before.currency;
  assert.equal(afterTransfer.get(rotationAccount(key,denom,'issuance')),before.supplyAtoms);
  assert.equal(afterTransfer.get(rotationAccount(key,denom,'wallet:'+address(13))),'17');
  assert.equal(afterTransfer.get(rotationAccount(key,'erc20:8453:'+replacement,'reserve_cash')),after.reserves[1]!.reserveUnits);
  assert.equal((await pool.query('SELECT count(*) FROM orio_settlement.receipt_claims')).rows[0].count,'11');
  await assert.rejects(advance([events[0]!,events[1]!,{...events[2]!,eventDigest:'a'.repeat(64)}]),/differs from committed journal/);
  await assert.rejects(advance([events[0]!,events[1]!,{...events[2]!,kind:'CHECKPOINT_7'}]),/no supported rotation journal adapter/);
  const advanced=await Promise.all([advance(),advance()]);
  assert.deepEqual(advanced,[{through,cursorPersisted:true,financialExecutionEnabled:false},
   {through,cursorPersisted:true,financialExecutionEnabled:false}]);
  assert.deepEqual((await pool.query('SELECT frontier FROM orio_rotation.history_cursors')).rows[0].frontier,through);
  assert.equal((await pool.query('SELECT count(*) FROM orio_rotation.history_windows')).rows[0].count,'1');
  await assert.rejects(advance(events.slice(0,2)),/Conflicting exact rotation window replay/);
  const readSnapshot=async():Promise<AutonomousAccountingSnapshot>=>
   (await pool!.query('SELECT snapshot FROM orio_rotation.economic_frontiers WHERE controller=$1',[key])).rows[0].snapshot;
  const observedAt='2026-11-28T23:00:00.000Z',txHash=(s:string)=>'0x'+s.repeat(64),activeScope={chainId:'8453',
   controller:key,rotationDigest:gasDigest(facts),generation:'1',activeAsset:replacement,activeBook:facts.newClaims,assetDecimals:18,observedAt};
  const allocation=(state:AutonomousAccountingSnapshot,buy:boolean)=> {
   const valuation={masterAssetId:state.state.masterAssetId,electionId:state.state.electionId,usd36PerToken:String(usd),
    evidenceDigest:'8'.repeat(64),observedAt,expiresAt:'2026-11-28T23:00:01.000Z',issuanceAllowed:true};
   const gross='2000000000000000000',atoms='1000000000000000000';
   const plan=buy?planPurchaseEpoch(state.state,valuation,[{id:'0000',masterUnits:gross}],observedAt):
    planRedemptionEpoch(state.state,valuation,[{id:'0000',tokenAtoms:atoms}],observedAt);
   const allocation=plan.allocations[0]!,n=plan.next;
   const payout='payoutMasterUnits' in allocation?allocation.payoutMasterUnits:'0';
   const transactionHash=txHash(buy?'3':'4'),blockNumber=buy?'4':'5',blockHash=txHash(buy?'5':'6');
   return {...activeScope,historyEvidence:[
    {logIndex:'2',address:before.currency,kind:'Transfer',eventDigest:'5'.repeat(64)},
    {logIndex:'5',address:key,kind:buy?'CHECKPOINT_0':'CHECKPOINT_1',eventDigest:'6'.repeat(64)}],
    proof:{transactionHash,checkpointLogIndex:'5',blockHash,blockNumber,operationId:txHash('7'),
     previousVersion:state.version,version:String(BigInt(state.version)+1n),kind:buy?'0':'1',supplyAtoms:n.supplyAtoms,
     referencePriceUsd36:n.priceUsd36.numerator,reserveMasterUnits:n.reserveMasterUnits,
     roundingUsd54:String(BigInt(n.roundingUsd36.numerator)*10n**18n/BigInt(n.roundingUsd36.denominator)),
     companyUnits:String(BigInt(state.company_units)+BigInt(allocation.companyMasterUnits)),cycle:n.cycle,phase:'1',
     masterUsd36:String(usd),pendingClaims:String(BigInt(state.pending_units)+BigInt(payout)),
     allocations:[{id:txHash('7'),owner:recipient,recipient,amount:'mintedAtoms' in allocation?allocation.mintedAtoms:atoms,
      payout,fee:allocation.feeMasterUnits,company:allocation.companyMasterUnits,gross:buy?gross:'0',logIndex:'3'}],
     receiptIndexes:['1','2','3','4','5'],companyWithdrawal:null}};
  };
  const run=async(report:ReturnType<typeof allocation>)=>{
   const bytes=Buffer.from(JSON.stringify({...report,digest:gasDigest(report),status:'FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED',
    ledgerPosted:false,financialExecutionEnabled:false}));
   return rehearseReplacementExecution(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  const purchase=allocation(await readSnapshot(),true);
  await assert.rejects(run({...purchase,proof:{...purchase.proof,reserveMasterUnits:'7'}}),/engine disagree/);
  const issued=await Promise.all([run(purchase),run(purchase)]);
  assert.deepEqual(issued,[{version:'8',journalSequence:'5',financialExecutionEnabled:false},{version:'8',journalSequence:'5',financialExecutionEnabled:false}]);
  const redemption=allocation(await readSnapshot(),false);
  const redeemed=await run(redemption);
  assert.equal(redeemed.version,'9');assert.equal(redeemed.journalSequence,'6');
  await assert.rejects(run({...redemption,proof:{...redemption.proof,pendingClaims:'1'}}),/Conflicting replacement execution replay/);
  assert.equal((await readSnapshot()).pending_units,redemption.proof.pendingClaims);
  const activeDelivery={...oldDelivery,generation:'1',asset:replacement,payoutBook:facts.newClaims,
   transactionHash:txHash('8'),blockNumber:'5',blockHash:redemption.proof.blockHash,logIndex:'8',transferLogIndex:'7',
   units:redemption.proof.pendingClaims,payoutEventDigest:'9'.repeat(64)};
  assert.equal((await pay(activeDelivery)).journalSequence,'7');
  assert.equal((await readSnapshot()).pending_units,'0');
  const economicsEvents=[purchase,redemption].flatMap(report=>report.historyEvidence.map(witness=>({...witness,generation:'1',
   blockHash:report.proof.blockHash,blockNumber:report.proof.blockNumber,transactionHash:report.proof.transactionHash})));
  const to={blockNumber:'5',blockHash:redemption.proof.blockHash,logIndex:through.logIndex,generation:'1',version:'9'};
  const history={chainId:'8453',controller:key,cursor:through,through:to,rotationDigest:gasDigest(facts),events:[...economicsEvents,
   {kind:'PayoutClaimed',generation:'1',address:facts.newClaims,logIndex:'8',eventDigest:activeDelivery.payoutEventDigest,
    transactionHash:activeDelivery.transactionHash,blockNumber:'5',blockHash:redemption.proof.blockHash}]};
  const advanceEconomics=async(report=history)=>{
   const bytes=Buffer.from(JSON.stringify({...report,digest:gasDigest(report),status:'BOUNDED_BASE_ROTATION_HISTORY_OBSERVED',
    cursorPersisted:false,ledgerPosted:false,financialExecutionEnabled:false}));
   return rehearseAdvanceRotationHistory(pool!,bytes,createHash('sha256').update(bytes).digest('hex'));
  };
  await assert.rejects(advanceEconomics({...history,events:history.events.slice(1)}),/omits a committed mint or burn/);
  await advanceEconomics();
  assert.deepEqual((await pool.query('SELECT frontier FROM orio_rotation.history_cursors')).rows[0].frontier,to);
  const active=await readSnapshot(),feeBody={...activeScope,retiredFee:{asset:master,recipient:facts.companyRecipient,units:'42'},
   proof:{...purchase.proof,transactionHash:txHash('b'),blockNumber:'6',blockHash:txHash('c'),
    previousVersion:'9',version:'10',kind:'6',operationId:'0x'+'a'.padStart(64,'0'),
    allocations:[],supplyAtoms:active.state.supplyAtoms,companyUnits:active.company_units,
    reserveMasterUnits:active.state.reserveMasterUnits,masterUsd36:'0',pendingClaims:active.pending_units,
    referencePriceUsd36:active.state.priceUsd36.numerator,
    roundingUsd54:String(BigInt(active.state.roundingUsd36.numerator)*10n**18n/BigInt(active.state.roundingUsd36.denominator))},
   historyEvidence:[{logIndex:'5',address:key,kind:'CHECKPOINT_6',eventDigest:'b'.repeat(64)}]};
  await assert.rejects(run({...feeBody,retiredFee:{...feeBody.retiredFee,recipient:address(22)}} as typeof feeBody),/identity differs/);
  await assert.rejects(run({...feeBody,retiredFee:{...feeBody.retiredFee,units:'101'}} as typeof feeBody),/Insufficient retired company cash/);
  const finalCursor={...to,blockNumber:'6',blockHash:feeBody.proof.blockHash,version:'10'};
  const finalHistory={...history,cursor:to,through:finalCursor,events:[{
   ...feeBody.historyEvidence[0]!,generation:'1',blockNumber:'6',blockHash:feeBody.proof.blockHash,
   transactionHash:feeBody.proof.transactionHash}]};
  const pinned=(value:unknown)=>{const bytes=Buffer.from(JSON.stringify(value));return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};};
  const window=pinned({...finalHistory,digest:gasDigest(finalHistory),status:'BOUNDED_BASE_ROTATION_HISTORY_OBSERVED',
   cursorPersisted:false,ledgerPosted:false,financialExecutionEnabled:false});
  const settlement=pinned({...feeBody,digest:gasDigest(feeBody),status:'FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED',
   ledgerPosted:false,financialExecutionEnabled:false});
  const replay=()=>rehearseReplayRotationWindow(pool!,window,async request=>{
   assert.deepEqual(request,{kind:'execution',transactionHash:feeBody.proof.transactionHash,logIndex:'5',generation:'1'});
   await assert.rejects(rehearseReplayRotationWindow(pool!,window,async()=>assert.fail('competing replay ran')),/already running/);
   return settlement;
  });
  const wrong={...feeBody,historyEvidence:[{...feeBody.historyEvidence[0]!,eventDigest:'d'.repeat(64)}]};
  await assert.rejects(rehearseReplayRotationWindow(pool!,window,async()=>pinned({...wrong,digest:gasDigest(wrong),
   status:'FINALIZED_BASE_REPLACEMENT_EXECUTION_OBSERVED',ledgerPosted:false,financialExecutionEnabled:false})),/omits the exact replay event/);
  assert.equal((await ledger.verify()).head.sequence,'7');
  await pool.query(`CREATE FUNCTION public.stop_rotation_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic cursor crash after journal'; END $$;
    CREATE TRIGGER stop_rotation_cursor BEFORE INSERT ON orio_rotation.history_windows
    FOR EACH ROW EXECUTE FUNCTION public.stop_rotation_cursor()`);
  await assert.rejects(replay(),/cursor crash after journal/);
  assert.deepEqual((await pool.query('SELECT frontier FROM orio_rotation.history_cursors')).rows[0].frontier,to);
  const postCrashHead=(await ledger.verify()).head;
  assert.equal(postCrashHead.sequence,'8');
  await pool.query('DROP TRIGGER stop_rotation_cursor ON orio_rotation.history_windows');
  assert.deepEqual(await replay(),{through:finalCursor,cursorPersisted:true,financialExecutionEnabled:false,verifiedReports:1,resumed:false});
  assert.deepEqual(await rehearseReplayRotationWindow(pool!,window,async()=>assert.fail('completed report was fetched again')),
   {through:finalCursor,cursorPersisted:true,financialExecutionEnabled:false,verifiedReports:0,resumed:true});
  assert.deepEqual((await ledger.verify()).head,postCrashHead);
  const bookedFee=new Map((await ledger.balances()).map(row=>[row.id,row.units]));
  assert.equal(bookedFee.get(rotationAccount(key,'erc20:8453:'+master,'company_cash')),'58');
  assert.equal(bookedFee.get(rotationAccount(key,'erc20:8453:'+replacement,'reserve_cash')),active.state.reserveMasterUnits);
  assert.equal(bookedFee.get(rotationAccount(key,'erc20:8453:'+replacement,'company_cash')),active.company_units);
  assert.deepEqual(await readSnapshot(),{...active,version:'10'});
  assert.equal((await ledger.verify()).ok,true);
 }finally{
  if(pool)await pool.end();
  if(created){await root.query('DROP DATABASE '+name);await root.query('DROP ROLE IF EXISTS '+user);}
  await root.end();
 }
});
