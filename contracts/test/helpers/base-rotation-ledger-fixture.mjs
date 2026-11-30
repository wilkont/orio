import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from '../../../services/control-foundation/node_modules/pg/lib/index.js';
import {ControlLedger} from '../../../services/control-foundation/src/ledger.ts';
import {gasDigest} from '../../../services/control-foundation/src/gas-policy.ts';
import {rehearseReplayRotationWindow,rotationAccount} from '../../../services/control-foundation/src/base-rotation-accounting.ts';

const migrations=new URL('../../../services/control-foundation/migrations/',import.meta.url);
const {Pool}=pg;
const migration=new URL('../../../services/control-foundation/pending-migrations/031_base_rotation_rehearsal.sql',import.meta.url);
const pinned=value=>{const bytes=Buffer.from(JSON.stringify(value));return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};};

/** Consume actual compiled VM receipts with synthetic canonical RPC anchors.
 * The only seeded balances are the independently captured pre-window state. */
export async function exerciseRotationLedger({before,after,rotation,history,reports,holder,expected}){
 const url=new URL(process.env.ORIO_TEST_DATABASE_URL);
 if(!['localhost','127.0.0.1'].includes(url.hostname)||url.pathname!=='/orio_test')throw Error('Isolated test harness required');
 const root=new Pool({connectionString:url.href}),db='orio_test_rotation_'+randomUUID().replaceAll('-',''),role=db+'_rt';
 let pool,created=false;
 try {
  await root.query('CREATE DATABASE '+db);created=true;
  url.pathname='/'+db;pool=new Pool({connectionString:url.href});
  for(const file of (await readdir(migrations)).filter(s=>Number(s.slice(0,3))<=12).sort())
   await pool.query((await readFile(new URL(file,migrations),'utf8')).replaceAll('orio_ledger_runtime',role));
  await pool.query(await readFile(migration,'utf8'));
  const ledger=new ControlLedger(pool),controller=before.controller,postings=[];
  const token=address=>'erc20:8453:'+address;
  const seed=async(asset,label,normalSide,units)=>{
   if(units==='0')return;
   const id=rotationAccount(controller,asset,label);
   await ledger.createAccount({id,asset,normalSide,allowNegative:false});
   postings.push({accountId:id,side:normalSide,units});
  };
  const [old]=before.claims;
  for(const leg of before.reserves){
   await seed(token(leg.asset),'reserve_cash','debit',leg.reserveUnits);
   await seed(token(leg.asset),'backing','credit',leg.reserveUnits);
   await seed(token(leg.asset),'company_cash','debit',leg.companyUnits);
   await seed(token(leg.asset),'company_revenue','credit',leg.companyUnits);
  }
  await seed(token(old.asset),'claim_cash','debit',old.payableUnits);
  await seed(token(old.asset),'claim_due:'+expected.recipient,'credit',old.payableUnits);
  await seed(token(before.currency),'issuance','debit',before.supplyAtoms);
  await seed(token(before.currency),'wallet:'+holder,'credit',before.supplyAtoms);
  await seed('USD54_MONETARY_MEMO','rounding_control','debit',before.roundingUsd54);
  await seed('USD54_MONETARY_MEMO','restricted_rounding','credit',before.roundingUsd54);
  const start=await ledger.post({idempotencyKey:'isolated-prior',externalRef:'synthetic-finalized-prefix',
   description:'Captured pre-rotation VM contract balances',postings});
  await pool.query('INSERT INTO orio_rotation.prior_checkpoints VALUES($1,$2,$3)',[controller,gasDigest(before),start.eventHash]);
  await pool.query('INSERT INTO orio_rotation.history_cursors VALUES($1,$2::jsonb)',[controller,JSON.stringify(history.cursor)]);
  const byTx=new Map([[rotation.transactionHash,pinned({before,after,receipt:rotation})],
   ...reports.map(report=>[(report.proof??report).transactionHash,pinned(report)])]);
  let requested=0;
  const resolve=async request=>{requested++;const report=byTx.get(request.transactionHash);assert.ok(report);return report;};
  const evidence=pinned(history);
  const first=await rehearseReplayRotationWindow(pool,evidence,resolve);
  assert.equal(first.verifiedReports,byTx.size);
  assert.equal(requested,byTx.size);
  assert.deepEqual(first.through,history.through);
  const balances=new Map((await ledger.balances()).map(row=>[row.id,row.units]));
  const units=(asset,label)=>balances.get(rotationAccount(controller,asset,label))??'0';
  assert.equal(units(token(after.activeMaster),'reserve_cash'),expected.reserve);
  assert.equal(units(token(after.activeMaster),'company_cash'),expected.company);
  assert.equal(units(token(before.activeMaster),'company_cash'),expected.retiredCompany);
  assert.equal(units(token(after.activeMaster),'claim_cash'),'0');
  assert.equal(units(token(before.activeMaster),'claim_cash'),'0');
  assert.equal(units(token(before.currency),'issuance'),expected.supply);
  assert.equal(units(token(before.currency),'wallet:'+holder),expected.holderUnits);
  assert.equal(units(token(before.currency),'wallet:'+expected.recipient),expected.recipientUnits);
  const info=await ledger.verify();
  assert.equal(info.ok,true);
  assert.equal((await rehearseReplayRotationWindow(pool,evidence,resolve)).verifiedReports,0);
  assert.equal(requested,byTx.size);
  assert.deepEqual((await ledger.verify()).head,info.head);
 }finally{
  if(pool)await pool.end();
  if(created){await root.query('DROP DATABASE '+db);await root.query('DROP ROLE IF EXISTS '+role);}
  await root.end();
 }
}
