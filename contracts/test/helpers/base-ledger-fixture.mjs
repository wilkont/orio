import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir,readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import pg from '../../../services/control-foundation/node_modules/pg/lib/index.js';
import { AutonomousSettlement } from '../../../services/control-foundation/src/autonomous-settlement.ts';
import { AutonomousImportWorker } from '../../../services/control-foundation/src/autonomous-import-worker.ts';
import { verifyActivatedBaseDeployment } from '../../../services/control-foundation/src/base-settlement-observer.ts';
import { initialMonetaryState } from '../../../services/control-foundation/src/monetary-engine.ts';
import { ControlLedger } from '../../../services/control-foundation/src/ledger.ts';
import { gasDigest } from '../../../services/control-foundation/src/gas-policy.ts';

const database='orio_base_ledger_qualification',login='orio_base_ledger_worker',runtime='orio_base_local_runtime';
const service=new URL('../../../services/control-foundation/',import.meta.url);

export async function verifyBaseLedgerFixture(input,coordinates,changeCursorHash){
 const url=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank');
 const container=process.env.ORIO_TEST_CONTAINER??'';
 const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
 if(!/^orio-control-test-[a-f0-9-]{36}$/.test(container)||url.hostname!=='127.0.0.1'||url.pathname!=='/orio_test'||
    docker('port',container,'5432')!==url.host||
    docker('inspect','--format','{{range .Mounts}}{{.Type}} {{.Destination}}{{end}}',container)!=='tmpfs /var/lib/postgresql/data')
   throw Error('Use isolated PostgreSQL container');
 const root=new pg.Pool({connectionString:url.href});
 let created=false,owner,scoped;
 try{
  const sql=await readFile(new URL('pending-migrations/025_base_ledger_local_scope.sql',service),'utf8');
  const rejected=await root.connect();
  try{await assert.rejects(rejected.query(sql),/isolated local qualification database/);}
  finally{await rejected.query('ROLLBACK');rejected.release();}
  await root.query('CREATE DATABASE '+database);created=true;
  const db=new URL(url);db.pathname='/'+database;
  owner=new pg.Pool({connectionString:db.href});
  const migrations=new URL('migrations/',service);
  for(const file of(await readdir(migrations)).filter(f=>/^\d{3}_.+\.sql$/.test(f)).sort())
   await owner.query((await readFile(new URL(file,migrations),'utf8')).replaceAll('orio_ledger_runtime',runtime));
  await owner.query(await readFile(new URL('pending-migrations/022_autonomous_settlement.sql',service),'utf8'));
  await owner.query(sql);
  const password='local-'+randomUUID();
  await owner.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'; GRANT orio_base_ledger_import TO ${login}`);
  const workerDb=new URL(db);workerDb.username=login;workerDb.password=password;
  scoped=new pg.Pool({connectionString:workerDb.href});
  const verified=await verifyActivatedBaseDeployment(input),c=verified.configuration,a=verified.activation;
  const state=initialMonetaryState(`erc20:8453:${c.master}`,'autonomous:fixed-master',6);
  for(const config of [c,{...c,id:'other-fixture'}])
   await owner.query(`INSERT INTO orio_autonomous.deployments(id,configuration,state,block_number,log_index)
     VALUES($1,$2::jsonb,$3::jsonb,$4,$5)`,[config.id,JSON.stringify(config),JSON.stringify(state),a.blockNumber,a.logIndex]);
  await assert.rejects(AutonomousSettlement.forLocalBaseRehearsal(scoped,input),/Unknown or changed/);
  await owner.query('INSERT INTO orio_autonomous.base_import_bindings VALUES($1,$2,$3,$4)',
   [login,c.id,verified.runtime.contractSetDigest,gasDigest(a)]);
  await assert.rejects(AutonomousSettlement.forLocalBaseRehearsal(owner,input),/scoped login/);
  const importer=await AutonomousSettlement.forLocalBaseRehearsal(scoped,input);
  const worker=new AutonomousImportWorker(input.first,input.second,c,importer);
  const ledger=new ControlLedger(owner);
  assert.deepEqual(await importer.cursor(),{blockNumber:a.blockNumber,logIndex:a.logIndex});
  await assert.rejects(importer.initialize(),/cannot initialize/);
  assert.deepEqual((await scoped.query('SELECT id FROM orio_autonomous.deployments')).rows,[{id:c.id}]);
  for(const sql of ['SELECT * FROM orio_ledger.journals','SELECT * FROM orio_autonomous.base_import_bindings',
    'DELETE FROM orio_autonomous.facts',"UPDATE orio_autonomous.deployments SET configuration='{}'"])
   await assert.rejects(scoped.query(sql),/permission denied/);
  await assert.rejects(scoped.query("SELECT orio_autonomous.base_import_claim('eip155:84532/tx:0x' || repeat('a',64) || '/log:1')"),/outside import scope/);
  await assert.rejects(importer.importClaim(coordinates.payout.transactionHash,coordinates.payout.logIndex),/Missing preceding/);
  assert.equal((await ledger.verify()).head.sequence,'0');
  assert.equal((await worker.step()).state,'EXECUTION_IMPORTED');
  assert.equal((await worker.step()).state,'TRANSFER_IMPORTED');
  changeCursorHash(true);
  await assert.rejects(worker.step(),/cursor no longer canonical/);
  changeCursorHash(false);
  assert.equal((await worker.step()).state,'TRANSFER_IMPORTED');
  await owner.query(`CREATE FUNCTION public.reject_base_fixture_journal() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected Base ledger write failure'; END $$`);
  await owner.query(`CREATE TRIGGER reject_base_fixture_journal BEFORE INSERT ON orio_ledger.journals
    FOR EACH ROW EXECUTE FUNCTION public.reject_base_fixture_journal()`);
  const cursorBeforeFault=await importer.cursor(),ledgerBeforeFault=await ledger.verify();
  await assert.rejects(worker.step(),/injected Base ledger write failure/);
  assert.deepEqual(await importer.cursor(),cursorBeforeFault);
  assert.deepEqual(await ledger.verify(ledgerBeforeFault.head),ledgerBeforeFault);
  await owner.query('DROP TRIGGER reject_base_fixture_journal ON orio_ledger.journals');
  assert.equal((await worker.step()).state,'EXECUTION_IMPORTED');
  assert.equal((await worker.step()).state,'CLAIM_IMPORTED');
  const before=await ledger.verify();
  assert.deepEqual(before.issues,[]);
  assert.equal(before.head.sequence,'5');
  const resumed=await AutonomousSettlement.forLocalBaseRehearsal(scoped,input);
  assert.deepEqual(await resumed.cursor(),await importer.cursor());
  const replay=await resumed.importClaim(coordinates.payout.transactionHash,coordinates.payout.logIndex,true);
  assert.equal(replay,'5');
  assert.deepEqual(await ledger.verify(before.head),before);
  assert.equal((await worker.step()).state,'EMPTY_ADVANCED');
  assert.equal((await worker.step()).state,'WAITING');
  const expected=gasDigest([c.id,`erc20:8453:${c.master}`,'company_cash']);
  assert.equal((await ledger.balances()).find(r=>r.id==='aut_'+expected).units,'19900');
  assert.equal((await owner.query('SELECT pending_units::text FROM orio_autonomous.deployments WHERE id=$1',[c.id])).rows[0].pending_units,'0');
 }finally{
  await Promise.all([scoped?.end(),owner?.end()]);
  try{
   if(created){
    for(let i=0;;i++){
     try{await root.query('DROP DATABASE '+database);break;}
     catch(error){if(error.code!=='55006'||i===9)throw error;await setTimeout(100);}
    }
    await root.query('DROP ROLE IF EXISTS '+login+',orio_base_ledger_import,'+runtime);
   }
  }finally{await root.end();}
 }
}
