import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client,Pool} from 'pg';
import {readFile} from 'node:fs/promises';
import {setTimeout} from 'node:timers/promises';
import {bootstrapAutonomousQualification} from '../src/autonomous-qualification-bootstrap.ts';
import type {AutonomousDeployment,AutonomousProof} from '../src/finalized-autonomous.ts';
import {qualificationSettlement} from '../src/autonomous-replay-fixture.ts';
import {auditAutonomousQualificationReplay} from '../src/autonomous-replay-audit.ts';
import {readAutonomousReplayPrefix} from '../src/autonomous-replay-prefix.ts';
import {applyAutonomousExecution,applyAutonomousPayout} from '../src/autonomous-accounting.ts';
import type {AutonomousAccountingSnapshot,AutonomousJournalSink} from '../src/autonomous-accounting.ts';
import {initialMonetaryState} from '../src/monetary-engine.ts';
import {gasDigest} from '../src/gas-policy.ts';
import {ControlLedger} from '../src/ledger.ts';
import type {Account,Posting} from '../src/ledger.ts';

const url=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank');
if(!['localhost','127.0.0.1'].includes(url.hostname)||url.pathname!=='/orio_test')
 throw Error('Use isolated local PostgreSQL');

async function dropQualification(admin:Client){
 for(let attempt=0;;attempt++){
  try{await admin.query('DROP DATABASE orio_control_qualification');return;}
  catch(error){
   if((error as {code?:string}).code!=='55006'||attempt===9)throw error;
   await setTimeout(100);
  }
 }
}

test('fresh qualification database binds one passwordless login and refuses replay or another database',async()=>{
 const address=(n:number)=>'0x'+String(n).padStart(40,'0');
 const config:AutonomousDeployment={id:'base-test',chainId:'84532',deploymentBlock:'123',controller:address(1),
  currency:address(2),vault:address(3),master:address(4),claims:address(5),companyRecipient:address(6),masterDecimals:6};
 const admin=new Client({connectionString:url.href});
 await admin.connect();
 let created=false,iamCreated=false;
 try{
  await assert.rejects(bootstrapAutonomousQualification(admin,config),/preflight rejected/);
  await admin.query('CREATE ROLE rds_iam NOLOGIN');iamCreated=true;
  await admin.query('CREATE DATABASE orio_control_qualification');created=true;
  const db=new URL(url);db.pathname='/orio_control_qualification';
  const client=new Client({connectionString:db.href});
  await client.connect();
  try{
   assert.equal((await bootstrapAutonomousQualification(client,config)).status,'QUALIFICATION_BOOTSTRAPPED');
   await assert.rejects(bootstrapAutonomousQualification(client,config),/preflight rejected/);
   assert.deepEqual((await client.query(`
     SELECT deployment_id,block_number::text,rolpassword IS NULL AS passwordless,
       pg_has_role('orio_autonomous_worker','rds_iam','MEMBER') AS iam,
       has_database_privilege('orio_autonomous_worker',current_database(),'TEMP') AS temp
     FROM orio_autonomous.import_bindings JOIN orio_autonomous.deployments ON id=deployment_id
      JOIN pg_authid ON rolname=login_role`
   )).rows,[{deployment_id:config.id,block_number:'123',passwordless:true,iam:true,temp:false}]);
  }finally{await client.end();}
 }finally{
  if(created){
   await dropQualification(admin);
   await admin.query('DROP ROLE IF EXISTS orio_autonomous_worker,orio_autonomous_import,orio_ledger_runtime');
  }
  if(iamCreated)await admin.query('DROP ROLE rds_iam');
  await admin.end();
 }
});

test('single-snapshot replay audit checks actual saved Sepolia proofs, quiet ranges and ledger integrity',async()=>{
 const admin=new Client({connectionString:url.href});
 await admin.connect();
 let created=false,iamCreated=false,pool:Pool|undefined;
 const c=qualificationSettlement.deployment;
 try{
  await admin.query('CREATE ROLE rds_iam NOLOGIN');iamCreated=true;
  await admin.query('CREATE DATABASE orio_control_qualification');created=true;
  const db=new URL(url);db.pathname='/orio_control_qualification';
  const seed=new Client({connectionString:db.href});
  await seed.connect();
  try{await bootstrapAutonomousQualification(seed,c);}finally{await seed.end();}
  pool=new Pool({connectionString:db.href});
  const ledger=new ControlLedger(pool),client=await pool.connect();
  try{
   const prefix=async()=>{
    await client.query('SET SESSION AUTHORIZATION orio_autonomous_worker');
    try{return await readAutonomousReplayPrefix(client);}
    finally{await client.query('RESET SESSION AUTHORIZATION');}
   };
   await assert.rejects(readAutonomousReplayPrefix(client),/Wrong test replay scope/);
   assert.deepEqual(await prefix(),{state:'DURABLE_REPLAY_PREFIX',throughBlock:c.deploymentBlock,logIndex:'-1',
    completedFinancialFacts:0,durableSteps:0,blockHash:null});
   await assert.rejects(ControlLedger.verifySnapshot(client),/read-only repeatable snapshot/);
   await assert.rejects(auditAutonomousQualificationReplay(client),/checkpoint/);
   const proofs=JSON.parse(await readFile(new URL('./fixtures/sepolia-replay-facts.json',import.meta.url),'utf8'));
   const asset=`erc20:84532:${c.master}`;
   let state:AutonomousAccountingSnapshot={state:initialMonetaryState(asset,'autonomous:fixed-master',c.masterDecimals),
    version:'0',pending_units:'0',company_units:'0'};
   let block=BigInt(c.deploymentBlock),index='-1';
   const emptyIndex=((1n<<256n)-1n).toString();
   const rows:{ref:string;proof:unknown;sequence:string|null}[]=[];
   const claims:{ref:string;op:string}[]=[];
   for(const {external_ref:ref,proof,journal_sequence:sequence} of proofs){
    const eventBlock=BigInt(proof.blockNumber),payout=sequence==='3';
    while(eventBlock-block>199n){
     const end=block+199n,emptyRef=`eip155:84532/autonomous:${c.id}/empty-through:${end}`;
     rows.push({ref:emptyRef,sequence:null,proof:{kind:'EMPTY_RANGE',fromBlock:String(block),afterLog:index,
      throughBlock:String(end),blockHash:'0x'+'a'.repeat(64)}});
     claims.push({ref:emptyRef,op:'autonomous-empty:'+c.id});
     block=end;index=emptyIndex;
    }
    const accounts=new Map<string,Account>(),postings:Posting[]=[];
    const post:AutonomousJournalSink=(label,token,normal,side,units)=>{
     if(units===0n)return;
     const denomination=typeof token==='string'?token:token?`erc20:84532:${c.currency}`:asset;
     const id='aut_'+gasDigest([c.id,denomination,label]);
     accounts.set(id,{id,asset:denomination,normalSide:normal,allowNegative:false});
     postings.push({accountId:id,side,units:String(units)});
    };
    state=payout?applyAutonomousPayout(state,proof.units,proof.recipient,post):
     applyAutonomousExecution(state,proof as AutonomousProof,post,'2026-11-25T18:38:39.166Z');
    for(const a of accounts.values())await ledger.createAccount(a);
    assert.equal((await ledger.post({idempotencyKey:'fixture:'+ref,externalRef:ref,description:'Saved Sepolia evidence fixture',postings})).sequence,sequence);
    for(const n of payout?[proof.logIndex,proof.transferLogIndex]:proof.receiptIndexes)
     claims.push({ref:`eip155:84532/tx:${proof.transactionHash}/log:${n}`,op:'autonomous:'+c.id});
    rows.push({ref,proof,sequence});
    block=eventBlock;index=payout?proof.logIndex:proof.checkpointLogIndex;
   }
   await client.query(`INSERT INTO orio_settlement.receipt_claims
    SELECT ref,'monetary',op FROM jsonb_to_recordset($1) AS x(ref text,op text)`,[JSON.stringify(claims)]);
   await client.query(`INSERT INTO orio_autonomous.facts
    SELECT ref,$2,proof,sequence FROM jsonb_to_recordset($1) AS x(ref text,proof jsonb,sequence bigint)`,[JSON.stringify(rows),c.id]);
   await client.query(`UPDATE orio_autonomous.deployments SET state=$1,version=$2,pending_units=$3,
    company_units=$4,block_number=$5,log_index=$6`,[JSON.stringify(state.state),state.version,state.pending_units,state.company_units,String(block),index]);
   const audit=await auditAutonomousQualificationReplay(client);
   assert.equal(audit.quietRanges,rows.length-3);
   assert.ok(audit.quietRanges>1800);
   assert.deepEqual(audit.balances,{reserve:'8908000',company:'102000',claims:'0'});
   const completed=await prefix();
   assert.equal(completed.completedFinancialFacts,3);
   assert.equal(completed.durableSteps,rows.length);
   assert.equal(completed.logIndex,qualificationSettlement.payout.logIndex);
   assert.equal(completed.blockHash,proofs.at(-1).proof.blockHash);
   await client.query("UPDATE orio_autonomous.deployments SET log_index=7");
   await assert.rejects(prefix(),/cursor differs/);
   await client.query("UPDATE orio_autonomous.deployments SET log_index=6");
   assert.equal((await auditAutonomousQualificationReplay(client,audit.ledgerHead)).priorCheckpointVerified,true);
   await assert.rejects(auditAutonomousQualificationReplay(client,{...audit.ledgerHead,eventHash:'f'.repeat(64)}),/checkpoint verification failed/);
   await client.query(`UPDATE orio_autonomous.deployments SET state=jsonb_set(state,'{supplyAtoms}','"1"')`);
   await assert.rejects(auditAutonomousQualificationReplay(client),/monetary state/);
   await client.query('UPDATE orio_autonomous.deployments SET state=$1',[JSON.stringify(state.state)]);
   await client.query("INSERT INTO orio_settlement.receipt_claims VALUES('foreign','monetary','other')");
   await assert.rejects(auditAutonomousQualificationReplay(client),/receipt ownership/);
  }finally{client.release();}
 }finally{
  await pool?.end();
  if(created){
   await dropQualification(admin);
   await admin.query('DROP ROLE IF EXISTS orio_autonomous_worker,orio_autonomous_import,orio_ledger_runtime');
  }
  if(iamCreated)await admin.query('DROP ROLE rds_iam');
  await admin.end();
 }
});
