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
import { auditLocalBaseLedgerSqlPolicy } from '../../../services/control-foundation/src/base-ledger-sql-policy.ts';

const database='orio_base_ledger_qualification',login='orio_base_ledger_worker',runtime='orio_base_local_runtime';
const installerLogin='orio_base_ledger_install_worker';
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
 let created=false,owner,scoped,installer;
 try{
  const sql=await readFile(new URL('pending-migrations/025_base_ledger_local_scope.sql',service),'utf8');
  const installSql=await readFile(new URL('pending-migrations/026_base_ledger_local_install.sql',service),'utf8');
  const rejected=await root.connect();
  try{
   await assert.rejects(rejected.query(installSql),/isolated local qualification database/);
   await rejected.query('ROLLBACK');
   await assert.rejects(rejected.query(sql),/isolated local qualification database/);
  }
  finally{await rejected.query('ROLLBACK');rejected.release();}
  await root.query('CREATE DATABASE '+database);created=true;
  const db=new URL(url);db.pathname='/'+database;
  owner=new pg.Pool({connectionString:db.href});
  const migrations=new URL('migrations/',service);
  for(const file of(await readdir(migrations)).filter(f=>/^\d{3}_.+\.sql$/.test(f)).sort())
   await owner.query((await readFile(new URL(file,migrations),'utf8')).replaceAll('orio_ledger_runtime',runtime));
  await owner.query(await readFile(new URL('pending-migrations/022_autonomous_settlement.sql',service),'utf8'));
  await owner.query(sql);
  await owner.query(installSql);
  const password='local-'+randomUUID();
  await owner.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'; GRANT orio_base_ledger_import TO ${login}`);
  const installerPassword='local-'+randomUUID();
  await owner.query(`CREATE ROLE ${installerLogin} LOGIN PASSWORD '${installerPassword}';
   GRANT orio_base_ledger_installer TO ${installerLogin}`);
  await owner.query(`REVOKE CONNECT,TEMPORARY ON DATABASE ${database} FROM PUBLIC;
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   GRANT CONNECT ON DATABASE ${database} TO ${login},${installerLogin}`);
  const audit=async()=>{
   const client=await owner.connect();
   try{return await auditLocalBaseLedgerSqlPolicy(client);}finally{client.release();}
  };
  assert.equal((await audit()).status,'LOCAL_BASE_LEDGER_SQL_POLICY_VERIFIED');
  await owner.query(`GRANT SELECT ON orio_autonomous.base_install_receipts TO ${installerLogin}`);
  await assert.rejects(audit(),/tables, columns or routines/);
  await owner.query(`REVOKE SELECT ON orio_autonomous.base_install_receipts FROM ${installerLogin}`);
  await owner.query(`GRANT TEMPORARY ON DATABASE ${database} TO ${login}`);
  await assert.rejects(audit(),/database privileges/);
  await owner.query(`REVOKE TEMPORARY ON DATABASE ${database} FROM ${login}`);
  await owner.query(`CREATE POLICY rejected_fixture_public ON orio_autonomous.facts FOR SELECT TO PUBLIC USING (true)`);
  await assert.rejects(audit(),/row policies/);
  await owner.query(`DROP POLICY rejected_fixture_public ON orio_autonomous.facts`);
  const workerDb=new URL(db);workerDb.username=login;workerDb.password=password;
  scoped=new pg.Pool({connectionString:workerDb.href});
  const installDb=new URL(db);installDb.username=installerLogin;installDb.password=installerPassword;
  installer=new pg.Pool({connectionString:installDb.href,max:2});
  const verified=await verifyActivatedBaseDeployment(input),c=verified.configuration,a=verified.activation;
  const state=initialMonetaryState(`erc20:8453:${c.master}`,'autonomous:fixed-master',6);
  for(const config of [c,{...c,id:'other-fixture'}])
   await owner.query(`INSERT INTO orio_autonomous.deployments(id,configuration,state,block_number,log_index)
     VALUES($1,$2::jsonb,$3::jsonb,$4,$5)`,[config.id,JSON.stringify(config),JSON.stringify(state),a.blockNumber,a.logIndex]);
  await assert.rejects(AutonomousSettlement.forLocalBaseRehearsal(scoped,input),/Unknown or changed/);
  const invoke='SELECT orio_autonomous.consume_bound_base_install() AS receipt';
  await assert.rejects(scoped.query(invoke),/permission denied/);
  await assert.rejects(installer.query(invoke),/No staged/);
  for(const sql of ["SELECT orio_autonomous.consume_bound_base_install('caller-selected')",
   'SELECT * FROM orio_autonomous.base_install_commands','SELECT * FROM orio_autonomous.base_install_receipts',
   'SELECT * FROM orio_ledger.journals',"UPDATE orio_autonomous.base_import_bindings SET contract_set_digest='wrong'"])
   await assert.rejects(installer.query(sql),/permission denied|does not exist/);
  const now=Date.now();
  const stage=(client,issued,expires,observed=now)=>client.query(`INSERT INTO orio_autonomous.base_install_commands
   VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)`,
   [installerLogin,'a'.repeat(64),'b'.repeat(64),'c'.repeat(64),c.id,verified.runtime.contractSetDigest,gasDigest(a),
    JSON.stringify(c),JSON.stringify(state),a.blockNumber,a.logIndex,observed,issued,expires]);
  for(const [issued,expires,observed,error] of [
   [now-10000,now-5000,now,/outside authorization window/],
   [now-1000,now+120000,now-300001,/readback is stale/],
  ]){
   const probe=await owner.connect();
   try{
    await probe.query('BEGIN');
    await stage(probe,issued,expires,observed);
    await probe.query('SET LOCAL SESSION AUTHORIZATION '+installerLogin);
    await assert.rejects(probe.query(invoke),error);
   }finally{try{await probe.query('ROLLBACK');}finally{probe.release();}}
  }
  await stage(owner,now-1000,now+120000);
  await assert.rejects(owner.query(`UPDATE orio_autonomous.base_install_commands SET expires_at_ms=$1`,[now+50000]),/append-only/);
  await owner.query('UPDATE orio_autonomous.deployments SET version=1 WHERE id=$1',[c.id]);
  await assert.rejects(installer.query(invoke),/opening state changed/);
  await owner.query('UPDATE orio_autonomous.deployments SET version=0 WHERE id=$1',[c.id]);
  await owner.query(`CREATE FUNCTION public.reject_install_fixture_receipt() RETURNS trigger
   LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected installation receipt failure'; END $$`);
  await owner.query(`CREATE TRIGGER reject_install_fixture_receipt BEFORE INSERT ON orio_autonomous.base_install_receipts
   FOR EACH ROW EXECUTE FUNCTION public.reject_install_fixture_receipt()`);
  await assert.rejects(installer.query(invoke),/injected installation receipt failure/);
  assert.equal((await owner.query('SELECT * FROM orio_autonomous.base_import_bindings')).rowCount,0);
  await assert.rejects(AutonomousSettlement.forLocalBaseRehearsal(scoped,input),/Unknown or changed/);
  await owner.query('DROP TRIGGER reject_install_fixture_receipt ON orio_autonomous.base_install_receipts');
  const results=await Promise.all([installer.query(invoke),installer.query(invoke)]);
  const installed=results[0].rows[0].receipt;
  assert.equal(installed.status,'LOCAL_BASE_LEDGER_INSTALL_RECORDED');
  assert.equal(installed.financialExecutionEnabled,false);
  assert.deepEqual(results[1].rows[0].receipt,installed);
  assert.equal((await owner.query('SELECT * FROM orio_autonomous.base_install_receipts')).rowCount,1);
  assert.equal((await owner.query('SELECT * FROM orio_autonomous.base_import_bindings')).rowCount,1);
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
  await Promise.all([scoped?.end(),installer?.end(),owner?.end()]);
  try{
   if(created){
    for(let i=0;;i++){
     try{await root.query('DROP DATABASE '+database);break;}
     catch(error){if(error.code!=='55006'||i===9)throw error;await setTimeout(100);}
    }
    await root.query('DROP ROLE IF EXISTS '+login+',orio_base_ledger_import,'+runtime+','+installerLogin+',orio_base_ledger_installer');
   }
  }finally{await root.end();}
 }
}
