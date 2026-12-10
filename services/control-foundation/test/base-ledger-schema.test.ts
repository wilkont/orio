import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { prepareBaseLedgerSchema } from '../scripts/prepare-base-ledger-schema.ts';
import { prepareBaseLedgerAccess } from '../scripts/prepare-base-ledger-access.ts';
import { prepareHostedBaseGasClosure } from '../scripts/prepare-hosted-base-gas-closure.ts';
import { prepareHostedBaseTreasuryCredit } from '../scripts/prepare-hosted-base-treasury-credit.ts';
import { hostedTreasuryPrivilegesSql,probeHostedBaseTreasuryPrivileges } from '../src/base-gas-treasury-hosted.ts';
import { dispatchGrantsQuery,dispatchIdentityQuery,inspectHostedBaseWalletDispatchSession } from '../src/base-wallet-dispatch-access.ts';
import { hostedGasOpeningJournalSql } from '../src/base-ledger-opening.ts';
import type { PoolClient } from 'pg';
import { hostedGasStager } from '../src/base-gas-hosted-admission.ts';
import { initialMonetaryState } from '../src/monetary-engine.ts';
import { gasAccounts } from '../src/gas-controls.ts';
import { quoteGas, type GasCost } from '../src/gas-policy.ts';
import { fixture as baseFeeFixture } from './fixtures/base-final-fee.ts';

const image = 'postgres@sha256:3b0cda93be7c8dba2ed484d19393d93845dc3dafb88973e248ba8e6d99d784e1';
const startup = `mkdir /tmp/orio-tls
openssl req -x509 -newkey rsa:2048 -days 1 -nodes -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout /tmp/orio-tls/server.key -out /tmp/orio-tls/server.crt 2>/dev/null
chown -R postgres:postgres /tmp/orio-tls
chmod 600 /tmp/orio-tls/server.key
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/orio-tls/server.crt -c ssl_key_file=/tmp/orio-tls/server.key`;

test('fresh production SQL runs atomically in an isolated PostgreSQL 17 TLS fixture', async () => {
  const { sql, receipt } = await prepareBaseLedgerSchema();
  assert.equal(receipt.sha256, createHash('sha256').update(sql).digest('hex'));
  const name = `orio-base-schema-test-${randomUUID()}`;
  const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
  docker(['run', '--detach', '--rm', '--network', 'none', '--name', name, '--mount', 'type=tmpfs,destination=/var/lib/postgresql/data',
    '-e', 'POSTGRES_PASSWORD=orio-local-test-only', image, 'sh', '-ceu', startup]);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres'],
        { stdio: 'ignore', timeout: 5_000 }).status === 0) { ready = true; break; }
      await setTimeout(250);
    }
    assert(ready, 'Disposable TLS PostgreSQL did not start');
    function query(input: string, user: string, database: string, sslmode = 'verify-full') {
      return spawnSync('docker', ['exec', '-i', '-e', 'PGPASSWORD=orio-local-test-only', '-e', 'PGSSLMODE=' + sslmode,
        '-e', 'PGSSLROOTCERT=/tmp/orio-tls/server.crt', name, 'psql', '-XAtqh', 'localhost', '-v', 'ON_ERROR_STOP=1',
        '-U', user, '-d', database, '-f', '-'], { input, encoding: 'utf8', timeout: 30_000 });
    }
    const owner = 'orio_base_admin', database = 'orio_base_ledger';
    const setup = query(`CREATE ROLE rds_iam NOLOGIN;
      CREATE ROLE orio_base_admin LOGIN CREATEROLE CREATEDB PASSWORD 'orio-local-test-only';
      GRANT rds_iam TO orio_base_admin WITH ADMIN OPTION;
      CREATE DATABASE orio_base_ledger OWNER orio_base_admin;
      CREATE DATABASE orio_fixture_other OWNER orio_base_admin;`, 'postgres', 'postgres');
    assert.equal(setup.status, 0, setup.stderr);
    for (const invalid of [query(sql, owner, database, 'disable'), query(sql, owner, 'orio_fixture_other')]) {
      assert.notEqual(invalid.status, 0);
      assert.match(invalid.stderr, /Fresh private Base ledger preflight rejected/);
    }
    const lateFailure = query(sql.replace(/COMMIT;\s*$/, 'SELECT 1/0;\nCOMMIT;'), owner, database);
    assert.notEqual(lateFailure.status, 0);
    assert.match(lateFailure.stderr, /division by zero/);
    const installed = query(sql, owner, database);
    assert.equal(installed.status, 0, installed.stderr);
    const postcheck = query(`SELECT (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()),
      (SELECT sequence FROM orio_ledger.chain_head), (SELECT count(*) FROM orio_autonomous.deployments),
      (SELECT count(*) FROM orio_settlement.receipt_claims), (SELECT state FROM orio_master.current_election),
      (SELECT count(*) FROM pg_roles WHERE rolname IN ('orio_base_ledger_worker','orio_base_ledger_install_worker'));
      BEGIN;
      SELECT orio_ledger.create_account('fixture_debit','LOCAL_TEST_UNITS','debit',false);
      SELECT orio_ledger.create_account('fixture_credit','LOCAL_TEST_UNITS','credit',false);
      SELECT sequence FROM orio_ledger.post_journal('schema-test','schema-fixture','Local rollback probe',
        '[{"accountId":"fixture_debit","side":"debit","units":"10"},{"accountId":"fixture_credit","side":"credit","units":"10"}]'::jsonb);
      SELECT j.request_hash = encode(sha256(convert_to(j.payload::text,'UTF8')),'hex'),
             j.event_hash = encode(sha256(convert_to(j.header::text,'UTF8')),'hex')
      FROM orio_ledger.journals j WHERE j.sequence = 1;
      ROLLBACK;
      SELECT sequence FROM orio_ledger.chain_head;`, owner, database);
    assert.equal(postcheck.status, 0, postcheck.stderr);
    assert.match(postcheck.stdout, /t\|0\|0\|0\|DEPOSIT_PAUSED\|0/);
    assert.match(postcheck.stdout, /\n1\nt\|t\n0\s*$/);
    const duplicate = query(sql, owner, database);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /Fresh private Base ledger preflight rejected/);

    const gasSql=await prepareHostedBaseGasClosure();
    for(const invalid of [query(gasSql,owner,'orio_fixture_other'),query(gasSql,owner,database,'disable')]){
      assert.notEqual(invalid.status,0);
      assert.match(invalid.stderr,/requires the production owner over TLS/);
    }
    const gasAccess=query(gasSql,owner,database);
    assert.equal(gasAccess.status,0,gasAccess.stderr);
    const gasWorker='orio_base_gas_close_worker';
    for(const login of [gasWorker,hostedGasStager]){
      assert.match(query('SELECT current_user;',login,database).stderr,/not permitted to log in|authentication failed/);
      assert.equal(query(`ALTER ROLE ${login} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
      for(const statement of ['SELECT * FROM orio_gas.base_close_commands;','SELECT * FROM orio_gas.reservations;',
        'SELECT * FROM orio_gas.costs;','SELECT * FROM orio_ledger.journals;',
        'SELECT * FROM orio_gas.hosted_company_close_evidence;','SELECT * FROM orio_gas.hosted_company_close_receipts;'])
        assert.match(query(statement,login,database).stderr,/permission denied/);
    }
    assert.match(query("SELECT orio_gas.stage_hosted_company_close('{}');",gasWorker,database).stderr,/permission denied/);
    assert.match(query("SELECT orio_gas.apply_hosted_company_close(repeat('a',64));",hostedGasStager,database).stderr,/permission denied/);
    assert.match(query("SELECT orio_gas.apply_bound_base_close(repeat('a',64));",gasWorker,database).stderr,/permission denied/);
    assert.match(query("SELECT orio_gas.apply_hosted_company_close(repeat('a',64));",gasWorker,database).stderr,/No current bound/);
    assert.match(query(gasSql,owner,database).stderr,/requires a paused unopened ledger/);

    const treasury=await prepareHostedBaseTreasuryCredit();
    assert.equal(treasury.sha256,createHash('sha256').update(treasury.sql).digest('hex'));
    assert.match(query(treasury.sql,owner,database,'disable').stderr,/requires the production owner over TLS/);
    const treasuryAccess=query(treasury.sql,owner,database);
    assert.equal(treasuryAccess.status,0,treasuryAccess.stderr);
    const treasuryStager='orio_base_treasury_stage_worker',treasuryWorker='orio_base_treasury_credit_worker';
    for(const login of [treasuryStager,treasuryWorker]){
      assert.match(query('SELECT current_user;',login,database).stderr,/not permitted to log in|authentication failed/);
      assert.equal(query(`ALTER ROLE ${login} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
      for(const table of ['orio_gas.base_company_credit_commands','orio_gas.base_company_credit_receipts','orio_ledger.journals'])
        assert.match(query(`SELECT * FROM ${table};`,login,database).stderr,/permission denied/);
    }
    const probe=async(login:string,operation:'stage'|'post')=>{
      const calls:string[]=[];
      return probeHostedBaseTreasuryPrivileges(operation,async()=>({
        query:(async(sql:string)=>{
          calls.push(sql);
          if(sql===hostedTreasuryPrivilegesSql){
            assert.equal(calls[0],'BEGIN READ ONLY');
            const response=query(`BEGIN READ ONLY; SELECT row_to_json(a) FROM (${sql}) a; ROLLBACK;`,login,database);
            assert.equal(response.status,0,response.stderr);
            return {rows:[JSON.parse(response.stdout.trim())]};
          }
          if(sql.startsWith('SELECT current_database'))return {rows:[{database,login,effective:login,tls:true,primary:true}]};
          assert(['BEGIN READ ONLY','COMMIT','ROLLBACK'].includes(sql));
          return {command:sql,rows:[]};
        }) as PoolClient['query'],
        release(){},
      }));
    };
    assert.equal((await probe(treasuryStager,'stage')).readOnly,true);
    assert.equal((await probe(treasuryWorker,'post')).readOnly,true);
    const temporaryDrift=`GRANT SELECT(deposit_wei) ON orio_gas.base_company_credit_commands TO ${treasuryStager};`;
    assert.equal(query(temporaryDrift,owner,database).status,0);
    await assert.rejects(probe(treasuryStager,'stage'),/privileges differ/);
    assert.equal(query(temporaryDrift.replace('GRANT','REVOKE').replace(' TO ',' FROM '),owner,database).status,0);
    const extraExecute=`GRANT EXECUTE ON FUNCTION orio_gas.apply_bound_base_company_credit() TO ${treasuryStager};`;
    assert.equal(query(extraExecute,owner,database).status,0);
    await assert.rejects(probe(treasuryStager,'stage'),/privileges differ/);
    assert.equal(query(extraExecute.replace('GRANT','REVOKE').replace(' TO ',' FROM '),owner,database).status,0);
    assert.equal((await probe(treasuryStager,'stage')).readOnly,true);
    const applyTreasury='SELECT orio_gas.apply_bound_base_company_credit();';
    assert.match(query(applyTreasury,treasuryStager,database).stderr,/permission denied/);
    assert.match(query("SELECT orio_gas.stage_hosted_base_company_credit('{}');",treasuryWorker,database).stderr,/permission denied/);
    assert.match(query(applyTreasury,treasuryWorker,database).stderr,/No staged company Gas Treasury credit/);

    const access = await prepareBaseLedgerAccess();
    assert.equal(access.receipt.sha256, createHash('sha256').update(access.sql).digest('hex'));
    const created = query(access.sql, owner, database);
    assert.equal(created.status, 0, created.stderr);
    const installer = 'orio_base_ledger_install_worker', writer = 'orio_base_ledger_worker';
    for (const principal of [installer, writer]) {
      const paused = query('SELECT current_user;', principal, database);
      assert.notEqual(paused.status, 0);
      assert.match(paused.stderr, /not permitted to log in|authentication failed/);
    }
    // Exercise capabilities only inside the disconnected TLS fixture, with synthetic evidence.
    const enable = query(`ALTER ROLE ${installer} LOGIN PASSWORD 'orio-local-test-only';
      ALTER ROLE ${writer} LOGIN PASSWORD 'orio-local-test-only';
      GRANT CONNECT ON DATABASE orio_base_ledger TO ${installer},${writer};`, owner, database);
    assert.equal(enable.status, 0, enable.stderr);
    const installerCall = 'SELECT orio_autonomous.consume_bound_base_install();';
    assert.match(query(installerCall, writer, database).stderr, /permission denied/);
    assert.match(query('SELECT * FROM orio_autonomous.base_install_commands;', installer, database).stderr, /permission denied/);
    assert.match(query(installerCall, installer, database).stderr, /No staged Base ledger installation/);
    const binding = 'SELECT deployment_id FROM orio_autonomous.base_release_binding();';
    assert.equal(query(binding, writer, database).stdout, '');
    const scope = 'SELECT authorization_id, first_provider, second_provider FROM orio_autonomous.base_writer_scope();';
    assert.equal(query(scope, writer, database).stdout, '');
    assert.match(query(scope, installer, database).stderr, /permission denied/);
    const configuration = { id: 'production-shape-fixture', chainId: '8453', master: '0x' + '11'.repeat(20) };
    const state = initialMonetaryState(`erc20:8453:${configuration.master}`, 'autonomous:fixed-master', 6);
    const archive = '{"fixture":true}', manifest = '{"chainId":"8453"}';
    const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
    const stage = query(`INSERT INTO orio_autonomous.deployments(id,configuration,state,block_number,log_index)
       VALUES ('${configuration.id}','${JSON.stringify(configuration)}','${JSON.stringify(state)}',100,1);
      INSERT INTO orio_autonomous.base_install_commands
      SELECT '${installer}', repeat('a',64), repeat('b',64), repeat('c',64), d.id, '${sha256(manifest)}', repeat('e',64),
        d.configuration,d.state,d.block_number,d.log_index, t.ms,t.ms,t.ms+60000
      FROM orio_autonomous.deployments d CROSS JOIN (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms) t;
      INSERT INTO orio_autonomous.base_writer_evidence VALUES (repeat('a',64),convert_to('${archive}','UTF8'),
        '${sha256(archive)}',convert_to('${manifest}','UTF8'),'${sha256(manifest)}','first.example','second.example');`, owner, database);
    assert.equal(stage.status, 0, stage.stderr);
    assert.equal(query(scope, writer, database).stdout, '');
    const firstInstall = query(installerCall, installer, database);
    const repeatedInstall = query(installerCall, installer, database);
    assert.equal(firstInstall.status, 0, firstInstall.stderr);
    assert.equal(repeatedInstall.stdout, firstInstall.stdout);
    assert.equal(JSON.parse(firstInstall.stdout).status, 'HOSTED_BASE_LEDGER_INSTALL_RECORDED');
    assert.equal(query(binding, writer, database).stdout.trim(), configuration.id);
    assert.equal(query(scope, writer, database).stdout.trim(), `${'a'.repeat(64)}|first.example|second.example`);
    assert.match(query('SELECT * FROM orio_autonomous.base_writer_evidence;', writer, database).stderr, /permission denied/);
    assert.match(query("UPDATE orio_autonomous.base_writer_evidence SET first_provider='changed.example';", owner, database).stderr, /append-only/);
    assert.match(query('SELECT * FROM orio_ledger.journals;', writer, database).stderr, /permission denied/);
    assert.equal(query('SELECT sequence FROM orio_ledger.chain_head;', owner, database).stdout.trim(), '0');

    const funding={authorizationId:'1'.repeat(64),authorizationDigest:'2'.repeat(64),evidenceDigest:'3'.repeat(64),
      receiptRef:'eip155:8453/tx:0x'+'4'.repeat(64)+'/log:1',depositWei:'1000',depositBeforeWei:'0',depositAfterWei:'1000',
      executionFeeWei:'50',l1FeeWei:'7',operatorFeeWei:'3',contractSetDigest:sha256(manifest),
      firstProvider:'first.example',secondProvider:'second.example'};
    const stageTreasury=(changes:Partial<typeof funding>={})=>query(
      `SELECT orio_gas.stage_hosted_base_company_credit('${JSON.stringify({...funding,...changes})}'::jsonb);`,treasuryStager,database);
    assert.match(stageTreasury({secondProvider:'unapproved.example'}).stderr,/differs from the installed Base deployment/);
    assert.match(stageTreasury({depositBeforeWei:'1'}).stderr,/Invalid initial company Gas Treasury funding evidence/);
    assert.equal(stageTreasury().stdout.trim(),funding.authorizationId);
    assert.equal(stageTreasury().stdout.trim(),funding.authorizationId);
    assert.match(stageTreasury({executionFeeWei:'51'}).stderr,/Conflicting hosted company Gas Treasury admission/);
    const projectedCredit=query(`BEGIN; ${applyTreasury} ${applyTreasury} ROLLBACK;`,treasuryWorker,database);
    assert.equal(projectedCredit.status,0,projectedCredit.stderr);
    const [one,two]=projectedCredit.stdout.trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(one,two);
    assert.deepEqual(one,{status:'HOSTED_COMPANY_GAS_CREDIT_RECORDED',authorizationId:funding.authorizationId,
      evidenceDigest:funding.evidenceDigest,journalSequence:'1',depositWei:'1000',companyNetworkFeeWei:'60',financialExecutionEnabled:false});
    assert.equal(query('SELECT count(*) FROM orio_gas.base_company_credit_receipts;',owner,database).stdout.trim(),'0');
    assert.equal(query('SELECT sequence FROM orio_ledger.chain_head;',owner,database).stdout.trim(),'0');
    const selectGas=(amount:string)=>`SELECT row_to_json(checked) FROM (${hostedGasOpeningJournalSql.replace('$1',amount)}) checked;`;
    assert.equal(query(selectGas('1000'),owner,database).stdout.trim(),'');
    const journalProof=query(`BEGIN; SET SESSION AUTHORIZATION ${treasuryWorker}; ${applyTreasury}
      RESET SESSION AUTHORIZATION; ${selectGas('999')} ${selectGas('1000')} ROLLBACK;`,'postgres',database);
    assert.equal(journalProof.status,0,journalProof.stderr);
    const proofs=journalProof.stdout.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(proofs.length,2);
    assert.equal(proofs[1].authorization_id,funding.authorizationId);
    assert.equal(proofs[1].deposit_wei,funding.depositWei);
    assert.equal(proofs[1].journal_sequence,'1');

    const walletSql=await readFile(new URL('../pending-migrations/base-hosted-wallet-admission.sql',import.meta.url),'utf8');
    assert.match(query(walletSql,owner,database,'disable').stderr,/production owner over TLS/);
    const walletInstall=query(walletSql,owner,database);
    assert.equal(walletInstall.status,0,walletInstall.stderr);
    const walletWorker='orio_base_wallet_admission_worker';
    assert.match(query('SELECT current_user;',walletWorker,database).stderr,/not permitted to log in|authentication failed/);
    assert.equal(query(`ALTER ROLE ${walletWorker} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
    assert.match(query('SELECT * FROM orio_gas.execution_bindings;',walletWorker,database).stderr,/permission denied/);
    assert.match(query('SELECT * FROM orio_gas.hosted_base_wallet_admissions;',walletWorker,database).stderr,/permission denied/);
    const {quote,operationId,relayerAddress}=baseFeeFixture('SEPARATE','300',Date.now()),accounts=gasAccounts(quote),tx=quote.transactionId;
    const approval='a'.repeat(64),signed='b'.repeat(64),policy='c'.repeat(64),evidence='d'.repeat(64);
    const prepared='eip155:8453:reservation:'+'e'.repeat(64),operation='eip155:8453:userop:'+'f'.repeat(64);
    const companyRelayer='gas_base_relayer_eth_'+relayerAddress;
    const cost:GasCost={operationId,executionRef:operation,evidenceDigest:evidence,outcome:'SUCCESS',
      executionWei:'1000',l1DataWei:'100',otherNetworkWei:'20'};
    const heldPostings=JSON.stringify([
      {accountId:accounts.held,side:'credit',units:quote.maximumPaymentUnits},
      {accountId:'fixture_customer_cash',side:'debit',units:quote.maximumPaymentUnits},
      {accountId:accounts.ethHeld,side:'debit',units:quote.maximumNetworkWei},
      {accountId:'fixture_company_capital',side:'credit',units:quote.maximumNetworkWei},
    ]);
    const synthetic=query(`SELECT orio_ledger.create_account('${accounts.held}','${quote.paymentAsset}','credit',false);
      SELECT orio_ledger.create_account('${accounts.prepaid}','${quote.paymentAsset}','credit',false);
      SELECT orio_ledger.create_account('fixture_customer_cash','${quote.paymentAsset}','debit',false);
      SELECT orio_ledger.create_account('${accounts.ethHeld}','native:8453:ETH','debit',false);
      SELECT orio_ledger.create_account('${accounts.ethAvailable}','native:8453:ETH','debit',false);
      SELECT orio_ledger.create_account('fixture_company_capital','native:8453:ETH','credit',false);
      INSERT INTO orio_gas.reservations
        SELECT '${tx}','${JSON.stringify(quote)}'::jsonb,repeat('1',64),j.sequence
        FROM orio_ledger.post_journal('fixture-hold','fixture-hold','Synthetic Base gas hold','${heldPostings}'::jsonb) j;
      INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES('${tx}','${operationId}','${prepared}');
      INSERT INTO orio_gas.signing_preparations VALUES('${tx}','${operationId}','${prepared}','0x'||repeat('1',64));`,owner,database);
    assert.equal(synthetic.status,0,synthetic.stderr);
    const walletCommand={transactionId:tx,operationId,sender:quote.ownerRef,quoteDigest:quote.digest,
      authorizationDigest:'1'.repeat(64),callDigest:quote.operations[0]!.callDigest,permitDigest:'0x'+'1'.repeat(64),
      reservationId:'0x'+'e'.repeat(64),userOperationHash:'0x'+'f'.repeat(64),signedEnvelopeDigest:signed,
      reportSha256:'2'.repeat(64),admissionDigest:'3'.repeat(64),blockTimestamp:String(Math.floor(Date.now()/1000)),
      requiredPrefundWei:'1000',contractSetDigest:sha256(manifest),firstProvider:'first.example',secondProvider:'second.example',
      archiveVersion:'fixture-proof-version'};
    const bindWallet=(patch:Partial<typeof walletCommand>={},login=walletWorker)=>query(`SELECT orio_gas.bind_hosted_base_wallet_admission(
      '${JSON.stringify({...walletCommand,...patch})}'::jsonb);`,login,database);
    assert.match(bindWallet({},gasWorker).stderr,/permission denied/);
    assert.match(bindWallet({blockTimestamp:'1'}).stderr,/stale/);
    assert.match(bindWallet({secondProvider:'unapproved.example'}).stderr,/installed Base deployment/);
    assert.match(bindWallet({permitDigest:'0x'+'2'.repeat(64)}).stderr,/protected signing preparation/);
    assert.match(bindWallet({quoteDigest:'4'.repeat(64)}).stderr,/committed gas reservation/);
    assert.match(bindWallet({archiveVersion:'x'.repeat(1025)}).stderr,/exact hosted wallet scope/);
    const bound=bindWallet();
    assert.equal(bound.status,0,bound.stderr);
    assert.deepEqual(JSON.parse(bound.stdout),{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',executionRef:operation,
      admissionDigest:walletCommand.admissionDigest,reportSha256:walletCommand.reportSha256,archiveVersion:walletCommand.archiveVersion,
      broadcastAuthorized:false,financialExecutionEnabled:false});
    assert.equal(bindWallet().stdout,bound.stdout);
    assert.match(bindWallet({reportSha256:'4'.repeat(64)}).stderr,/Conflicting hosted wallet/);
    assert.match(bindWallet({archiveVersion:'different-version'}).stderr,/Conflicting hosted wallet/);
    assert.equal(query('SELECT sequence FROM orio_ledger.chain_head;',owner,database).stdout.trim(),'1');
    const dispatcher='orio_base_wallet_dispatch_worker';
    assert.match(query('SELECT current_user;',dispatcher,database).stderr,/not permitted to log in|authentication failed/);
    assert.equal(query(`ALTER ROLE ${dispatcher} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
    assert.match(query('SELECT * FROM orio_gas.hosted_base_wallet_dispatch_claims;',dispatcher,database).stderr,/permission denied/);
    assert.match(bindWallet({},dispatcher).stderr,/permission denied/);
    const dispatch={transactionId:tx,operationId,executionRef:operation,signedEnvelopeDigest:signed,
      admissionDigest:walletCommand.admissionDigest,reportSha256:walletCommand.reportSha256,archiveVersion:walletCommand.archiveVersion,
      signedRequestDigest:'a'.repeat(64),bundlerScopeDigest:'b'.repeat(64),expiresAtMs:String(Date.parse(quote.expiresAt)-1)};
    const claimWallet=(patch:Partial<typeof dispatch>={},login=dispatcher)=>query(`SELECT orio_gas.claim_hosted_base_wallet_dispatch(
      '${JSON.stringify({...dispatch,...patch})}'::jsonb);`,login,database);
    assert.match(claimWallet({},walletWorker).stderr,/permission denied/);
    assert.match(claimWallet({archiveVersion:'other-version'}).stderr,/retained operation admission/);
    assert.match(claimWallet({expiresAtMs:'1'}).stderr,/stale, expired or closed/);
    const {signedRequestDigest:_request,bundlerScopeDigest:_scope,expiresAtMs:_expiry,...dispatchIdentity}=dispatch;
    const readAttempt=(changes:Partial<typeof dispatchIdentity>={},login=dispatcher)=>query(
      `BEGIN READ ONLY; SELECT orio_gas.read_hosted_base_wallet_dispatch('${JSON.stringify({
        ...dispatchIdentity,contractSetDigest:walletCommand.contractSetDigest,...changes})}'::jsonb); ROLLBACK;`,login,database);
    assert.match(readAttempt({},walletWorker).stderr,/permission denied/);
    assert.match(readAttempt({archiveVersion:'changed-version'}).stderr,/differs from the retained operation admission/);
    const missing=readAttempt();
    assert.equal(missing.status,0,missing.stderr);
    assert.deepEqual(JSON.parse(missing.stdout),{status:'WALLET_DISPATCH_ATTEMPT_NOT_RECORDED',
      executionRef:operation,admissionDigest:walletCommand.admissionDigest,signedRequestDigest:null,bundlerScopeDigest:null,
      claimedAtMs:null,expiresAtMs:null,submissionObserved:false,retryAuthorized:false});
    const dispatchReader='orio_base_wallet_dispatch_reader';
    assert.match(query('SELECT current_user;',dispatchReader,database).stderr,/not permitted to log in|authentication failed/);
    assert.equal(query(`ALTER ROLE ${dispatchReader} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
    const readQuote=(patch:Partial<typeof dispatchIdentity>={},login=dispatchReader)=>query(
      `BEGIN READ ONLY; SELECT orio_gas.read_hosted_base_wallet_settlement_quote('${JSON.stringify({
        ...dispatchIdentity,contractSetDigest:walletCommand.contractSetDigest,...patch})}'::jsonb); ROLLBACK;`,login,database);
    assert.match(readQuote().stderr,/requires a recorded dispatch/);
    const claim=claimWallet();
    assert.equal(claim.status,0,claim.stderr);
    assert.deepEqual(JSON.parse(claim.stdout),{status:'HOSTED_BASE_WALLET_DISPATCH_ATTEMPT_CONSUMED',executionRef:operation,
      signedRequestDigest:dispatch.signedRequestDigest,bundlerScopeDigest:dispatch.bundlerScopeDigest,
      expiresAtMs:dispatch.expiresAtMs,submitted:false,financialExecutionEnabled:false});
    const found=readAttempt();
    assert.equal(found.status,0,found.stderr);
    assert.equal(readAttempt({},dispatchReader).stdout,found.stdout);
    assert.match(readQuote({},dispatcher).stderr,/permission denied/);
    assert.match(readQuote({archiveVersion:'other-version'}).stderr,/differs from the retained operation admission/);
    const returnedQuote=readQuote();
    assert.equal(returnedQuote.status,0,returnedQuote.stderr);
    assert.deepEqual(JSON.parse(returnedQuote.stdout),{quote,authorizationDigest:walletCommand.authorizationDigest});
    assert.match(claimWallet({},dispatchReader).stderr,/permission denied/);
    assert.match(bindWallet({},dispatchReader).stderr,/permission denied/);
    assert.match(query('SELECT * FROM orio_gas.hosted_base_wallet_dispatch_claims;',dispatchReader,database).stderr,/permission denied/);
    const {claimedAtMs,...recovered}=JSON.parse(found.stdout);
    assert(BigInt(claimedAtMs)<BigInt(dispatch.expiresAtMs));
    assert.deepEqual(recovered,{status:'WALLET_DISPATCH_ATTEMPT_RECORDED',executionRef:operation,
      admissionDigest:walletCommand.admissionDigest,signedRequestDigest:dispatch.signedRequestDigest,
      bundlerScopeDigest:dispatch.bundlerScopeDigest,expiresAtMs:dispatch.expiresAtMs,
      submissionObserved:false,retryAuthorized:false});
    assert.match(claimWallet().stderr,/attempt already consumed/);
    assert.match(claimWallet({signedRequestDigest:'f'.repeat(64)}).stderr,/attempt already consumed/);
    assert.equal(query('SELECT sequence FROM orio_ledger.chain_head;',owner,database).stdout.trim(),'1');
    const inspectDispatch=()=>inspectHostedBaseWalletDispatchSession(async()=>({
      query:(async(sql:string)=>{
        if(sql===dispatchGrantsQuery||sql===dispatchIdentityQuery){
          const result=query(`BEGIN READ ONLY; SELECT row_to_json(a) FROM (${sql}) a; ROLLBACK;`,dispatcher,database);
          assert.equal(result.status,0,result.stderr);
          return {rows:[JSON.parse(result.stdout.trim())]};
        }
        assert(['BEGIN READ ONLY','ROLLBACK'].includes(sql));
        return {command:sql,rows:[]};
      }) as PoolClient['query'],
      release(){},
    }));
    assert.equal((await inspectDispatch()).claimExecuted,false);
    assert.equal(query(`GRANT SELECT (operation_id) ON orio_gas.hosted_base_wallet_dispatch_claims TO ${dispatcher};`,owner,database).status,0);
    await assert.rejects(inspectDispatch(),/unexpected permissions/);
    assert.equal(query(`REVOKE SELECT (operation_id) ON orio_gas.hosted_base_wallet_dispatch_claims FROM ${dispatcher};`,owner,database).status,0);
    const close=`SELECT orio_gas.apply_hosted_company_close('${approval}');`;
    assert.match(query(close,gasWorker,database).stderr,/No current bound Base gas command/);
    const accepted={transactionId:tx,quoteDigest:quote.digest,signedPayloadDigest:signed,policyDigest:policy,cost,
      expiresAt:String(Date.now()+60_000),approvalDigest:approval,contractSetDigest:sha256(manifest),
      firstProvider:'first.example',secondProvider:'second.example',nativeTransactionHash:'0x'+'1'.repeat(64),
      relayer:relayerAddress,entryPointDebitWei:'900',networkExpenseWei:'1120',settlementKind:'SUCCESS'};
    const admit=(patch:Partial<typeof accepted>={})=>query(`SELECT orio_gas.stage_hosted_company_close(
      '${JSON.stringify({...accepted,...patch})}'::jsonb);`,hostedGasStager,database);
    assert.match(admit({signedPayloadDigest:'2'.repeat(64)}).stderr,/committed authorization/);
    assert.match(admit({secondProvider:'unapproved.example'}).stderr,/installed Base deployment/);
    assert.match(admit({networkExpenseWei:'1121'}).stderr,/does not match Base network expense/);
    assert.match(admit({relayer:'0x'+'0'.repeat(40)}).stderr,/violates check constraint/);
    assert.equal(query('SELECT count(*) FROM orio_gas.base_close_commands;',owner,database).stdout.trim(),'0');
    assert.equal(admit().stdout.trim(),approval);
    assert.equal(admit().stdout.trim(),approval);
    assert.match(admit({policyDigest:'5'.repeat(64)}).stderr,/Conflicting hosted gas admission/);
    const unavailable=query(close,gasWorker,database);
    assert.notEqual(unavailable.status,0);
    assert.match(unavailable.stderr,/Insufficient|negative balance/i);
    const counts=`SELECT (SELECT count(*) FROM orio_gas.costs),(SELECT count(*) FROM orio_gas.closures),
      (SELECT count(*) FROM orio_gas.hosted_company_close_receipts),(SELECT sequence FROM orio_ledger.chain_head);`;
    assert.equal(query(counts,owner,database).stdout.trim(),'0|0|0|1');
    const topUp=query(`SELECT orio_ledger.create_account('${companyRelayer}','native:8453:ETH','debit',false);
      SELECT orio_ledger.post_journal('fixture-relayer-fund','fixture-relayer-fund','Synthetic company ETH',
        '[{"accountId":"${companyRelayer}","side":"debit","units":"1000"},{"accountId":"fixture_company_capital","side":"credit","units":"1000"}]');`,owner,database);
    assert.equal(topUp.status,0,topUp.stderr);
    const settled=query(close,gasWorker,database);
    assert.equal(settled.status,0,settled.stderr);
    assert.equal(JSON.parse(settled.stdout).chargeUnits,'1120');
    assert.equal(JSON.parse(settled.stdout).refundUnits,'1220');
    assert.equal(query(close,gasWorker,database).stdout,settled.stdout);
    // Simulate a response lost after commit and recovered after approval expiry.
    const expire=query(`BEGIN;
      ALTER TABLE orio_gas.base_close_commands DISABLE TRIGGER immutable_base_close_command;
      UPDATE orio_gas.base_close_commands SET expires_at=clock_timestamp()-interval '1 second' WHERE approval_digest='${approval}';
      ALTER TABLE orio_gas.base_close_commands ENABLE TRIGGER immutable_base_close_command;
      COMMIT;`,owner,database);
    assert.equal(expire.status,0,expire.stderr);
    assert.equal(query(close,gasWorker,database).stdout,settled.stdout);
    assert.equal(query(counts,owner,database).stdout.trim(),'1|1|1|5');
    const units=(id:string)=>query(`SELECT units FROM orio_ledger.balances WHERE id='${id}';`,owner,database).stdout.trim();
    assert.equal(units(companyRelayer),'780');
    assert.equal(units(accounts.ethAvailable),'1440');
    assert.equal(units(accounts.ethHeld),'0');
    assert.equal(units(accounts.prepaid),'1220');

    function prepareFailure(kind:'outer'|'inner',id:string){
      const failedQuote=quoteGas({...quote,transactionId:'company-paid-'+kind+'-revert'},quote.estimatedAt);
      const failedAccounts=gasAccounts(failedQuote),failedTx=failedQuote.transactionId,failedApproval=id.repeat(64);
      const failedPrepared='eip155:8453:reservation:'+failedApproval,failedOperation='eip155:8453:userop:'+failedApproval;
      // Use distinct reservation and UserOperation references in the shared replay registry.
      const operationRef=failedOperation.replace(/.$/,'f');
      const failedHold=JSON.stringify([
      {accountId:failedAccounts.held,side:'credit',units:failedQuote.maximumPaymentUnits},
      {accountId:'fixture_customer_cash',side:'debit',units:failedQuote.maximumPaymentUnits},
      {accountId:failedAccounts.ethHeld,side:'debit',units:failedQuote.maximumNetworkWei},
      {accountId:'fixture_company_capital',side:'credit',units:failedQuote.maximumNetworkWei},
    ]);
      const failedReservation=query(`SELECT orio_ledger.create_account('${failedAccounts.held}','${failedQuote.paymentAsset}','credit',false);
      SELECT orio_ledger.create_account('${failedAccounts.ethHeld}','native:8453:ETH','debit',false);
      INSERT INTO orio_gas.reservations
        SELECT '${failedTx}','${JSON.stringify(failedQuote)}'::jsonb,repeat('2',64),j.sequence
        FROM orio_ledger.post_journal('${kind}-hold','${kind}-hold','Synthetic failed Base hold','${failedHold}'::jsonb) j;
      INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES('${failedTx}','${operationId}','${failedPrepared}');
      INSERT INTO orio_gas.signing_preparations VALUES('${failedTx}','${operationId}','${failedPrepared}','0x'||repeat('2',64));
      INSERT INTO orio_gas.execution_bindings VALUES('${failedTx}','${operationId}','${operationRef}','${signed}');`,owner,database);
      assert.equal(failedReservation.status,0,failedReservation.stderr);
      return {failedAccounts,failedCommand:{transactionId:failedTx,quoteDigest:failedQuote.digest,approvalDigest:failedApproval,
        nativeTransactionHash:'0x'+failedApproval,entryPointDebitWei:kind==='outer'?'0':'1201',
        settlementKind:kind==='outer'?'COMPANY_PAID_OUTER_REVERT':'COMPANY_PAID_USEROP_REVERT',
        cost:{...cost,outcome:'REVERT',executionRef:operationRef,evidenceDigest:failedApproval} as GasCost}};
    }
    const {failedAccounts,failedCommand}=prepareFailure('outer','2');
    assert.match(admit({...failedCommand,entryPointDebitWei:'1'}).stderr,/does not match Base network expense/);
    assert.equal(admit(failedCommand).stdout.trim(),failedCommand.approvalDigest);
    const closeFailure=`SELECT orio_gas.apply_hosted_company_close('${failedCommand.approvalDigest}');`;
    assert.match(query(closeFailure,gasWorker,database).stderr,/Insufficient|negative balance/i);
    assert.equal(query(counts,owner,database).stdout.trim(),'1|1|1|6');
    const relayerTopUp=query(`SELECT orio_ledger.post_journal('fixture-relayer-top-up','fixture-relayer-top-up','Synthetic company ETH',
        '[{"accountId":"${companyRelayer}","side":"debit","units":"500"},{"accountId":"fixture_company_capital","side":"credit","units":"500"}]');`,
      owner,database);
    assert.equal(relayerTopUp.status,0,relayerTopUp.stderr);
    const failureReceipt=query(closeFailure,gasWorker,database);
    assert.equal(failureReceipt.status,0,failureReceipt.stderr);
    assert.deepEqual(JSON.parse(failureReceipt.stdout),{status:'COMPANY_PAID_BUNDLE_REVERT',actualNetworkWei:'1120',
      chargeUnits:'0',refundUnits:'2340',customerCharged:false});
    assert.equal(query(closeFailure,gasWorker,database).stdout,failureReceipt.stdout);
    assert.equal(query(counts,owner,database).stdout.trim(),'2|2|2|8');
    assert.equal(units(companyRelayer),'160');
    assert.equal(units(accounts.ethAvailable),'3780');
    assert.equal(units(failedAccounts.ethHeld),'0');
    assert.equal(units(accounts.prepaid),'3560');
    assert.equal(units(accounts.reimbursement),'1120');
    const innerFailure=prepareFailure('inner','3');
    assert.match(admit({...innerFailure.failedCommand,settlementKind:'COMPANY_PAID_OUTER_REVERT'}).stderr,/does not match Base network expense/);
    assert.equal(admit(innerFailure.failedCommand).stdout.trim(),innerFailure.failedCommand.approvalDigest);
    const closeInner=`SELECT orio_gas.apply_hosted_company_close('${innerFailure.failedCommand.approvalDigest}');`;
    const innerReceipt=query(closeInner,gasWorker,database);
    assert.equal(innerReceipt.status,0,innerReceipt.stderr);
    assert.equal(innerReceipt.stdout,failureReceipt.stdout);
    assert.equal(query(closeInner,gasWorker,database).stdout,innerReceipt.stdout);
    assert.equal(query(counts,owner,database).stdout.trim(),'3|3|3|10');
    assert.equal(units(companyRelayer),'241');
    assert.equal(units(accounts.ethAvailable),'4919');
    assert.equal(units(innerFailure.failedAccounts.ethHeld),'0');
    assert.equal(units(accounts.prepaid),'5900');
    assert.equal(units(accounts.reimbursement),'1120');

    const walletCloseSql=await readFile(new URL('../pending-migrations/base-hosted-wallet-gas-closure.sql',import.meta.url),'utf8');
    assert.match(query(walletCloseSql,owner,database,'disable').stderr,/paused private ledger owner over TLS/);
    const walletCloseInstalled=query(walletCloseSql,owner,database);
    assert.equal(walletCloseInstalled.status,0,walletCloseInstalled.stderr);
    // Run the packaged diagnostic's SQL against the migrated TLS database and isolate its other checks.
    const { createWalletGasReadbackHandler, walletGasArchiveReadbackCanary } = await import(
      new URL('../../../contracts/sdk/base-wallet-gas-readback.mjs', import.meta.url).href);
    const readbackArn='arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-approval-prod:1';
    const diagnosticRows:unknown[]=[];
    const diagnostic=createWalletGasReadbackHandler({
      versionArn:readbackArn,
      archiveScope:{bucket:'orio-base-wallet-admission-720232346199-useast1',
        encryptionKeyArn:'arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111',
        firstProvider:'fixture-primary',secondProvider:'fixture-secondary'},
      canary:{...walletGasArchiveReadbackCanary().reference,versionId:'fixture-version'},
      first:{sourceId:'fixture-primary',endpoint:'https://primary.example/'},
      second:{sourceId:'fixture-secondary',endpoint:'https://secondary.example/'},
    },{
      connectRead:async()=>({
        query:async(sql:string)=>{
          if(sql==='BEGIN READ ONLY'||sql==='ROLLBACK')return {rows:[]};
          const result=query(`BEGIN READ ONLY; SELECT row_to_json(probe) FROM (${sql}) AS probe; ROLLBACK;`,dispatchReader,database);
          const row=result.status===0?JSON.parse(result.stdout.trim()):{error:result.stderr};
          diagnosticRows.push(row);
          assert.equal(result.status,0,result.stderr);
          return {rows:[row]};
        },
        release(){},
      }),
      fetchImplementation:async()=>{throw Error('RPC is outside the SQL fixture');},
      archiveClient:{send:async()=>{throw Error('S3 is outside the SQL fixture');}},
    });
    const observeLedger=async()=>{
      const result=await diagnostic({action:'check-wallet-gas-readback'},{invokedFunctionArn:readbackArn});
      assert.equal(result.error,'WALLET_GAS_READBACK_FAILED');
      assert.equal(result.checks.rpc,false);
      assert.equal(result.checks.archive,false);
      return result.checks.ledger;
    };
    assert.equal(await observeLedger(),true,JSON.stringify(diagnosticRows));
    assert.equal(query(`GRANT SELECT (sequence) ON orio_ledger.journals TO ${dispatchReader};`,owner,database).status,0);
    assert.equal(await observeLedger(),false);
    assert.equal(query(`REVOKE SELECT (sequence) ON orio_ledger.journals FROM ${dispatchReader};`,owner,database).status,0);
    assert.equal(await observeLedger(),true);
    assert.equal(query('SELECT count(*) FROM orio_gas.hosted_close_native_receipts;',owner,database).stdout.trim(),'3');
    const walletStager='orio_base_wallet_gas_stager',walletCloser='orio_base_wallet_gas_worker';
    for(const role of [walletStager,walletCloser]){
      assert.match(query('SELECT current_user;',role,database).stderr,/not permitted to log in|authentication failed/);
      assert.equal(query(`ALTER ROLE ${role} LOGIN PASSWORD 'orio-local-test-only';`,owner,database).status,0);
      for(const statement of ['SELECT * FROM orio_gas.hosted_wallet_close_evidence;',
        'SELECT * FROM orio_gas.hosted_wallet_close_approvals;',
        'SELECT * FROM orio_gas.hosted_close_native_receipts;',
        'SELECT orio_gas.apply_bound_base_close(NULL);'])
        assert.match(query(statement,role,database).stderr,/permission denied/);
    }

    const inclusive=baseFeeFixture('ENTRYPOINT_INCLUSIVE','0',Date.now());
    const walletQuote=quoteGas({...inclusive.quote,transactionId:'wallet-inclusive-close'},inclusive.quote.estimatedAt);
    const walletAccounts=gasAccounts(walletQuote),walletTx=walletQuote.transactionId,walletOp=inclusive.operationId;
    const walletReservation='0x'+'4'.repeat(64),walletUserOp='0x'+'5'.repeat(64);
    const walletPrepared='eip155:8453:reservation:'+walletReservation.slice(2);
    const walletExecution='eip155:8453:userop:'+walletUserOp.slice(2);
    const walletHold=JSON.stringify([
      {accountId:walletAccounts.held,side:'credit',units:walletQuote.maximumPaymentUnits},
      {accountId:'fixture_customer_cash',side:'debit',units:walletQuote.maximumPaymentUnits},
      {accountId:walletAccounts.ethHeld,side:'debit',units:walletQuote.maximumNetworkWei},
      {accountId:'fixture_company_capital',side:'credit',units:walletQuote.maximumNetworkWei},
    ]);
    const walletSetup=query(`SELECT orio_ledger.create_account('${walletAccounts.held}','${walletQuote.paymentAsset}','credit',false);
      SELECT orio_ledger.create_account('${walletAccounts.ethHeld}','native:8453:ETH','debit',false);
      INSERT INTO orio_gas.reservations
        SELECT '${walletTx}','${JSON.stringify(walletQuote)}'::jsonb,repeat('1',64),j.sequence
        FROM orio_ledger.post_journal('wallet-hold','wallet-hold','Synthetic inclusive wallet hold','${walletHold}'::jsonb) j;
      INSERT INTO orio_gas.submissions(transaction_id,operation_id,execution_ref) VALUES('${walletTx}','${walletOp}','${walletPrepared}');
      INSERT INTO orio_gas.signing_preparations VALUES('${walletTx}','${walletOp}','${walletPrepared}','0x'||repeat('1',64));`,owner,database);
    assert.equal(walletSetup.status,0,walletSetup.stderr);
    const walletAdmission={...walletCommand,transactionId:walletTx,operationId:walletOp,quoteDigest:walletQuote.digest,
      callDigest:walletQuote.operations[0]!.callDigest,reservationId:walletReservation,userOperationHash:walletUserOp,
      blockTimestamp:String(Math.floor(Date.now()/1000))};
    const walletBinding=bindWallet(walletAdmission);
    assert.equal(walletBinding.status,0,walletBinding.stderr);
    const walletDispatch={...dispatch,transactionId:walletTx,operationId:walletOp,executionRef:walletExecution,
      expiresAtMs:String(Date.parse(walletQuote.expiresAt)-1)};
    const closure={transactionId:walletTx,quoteDigest:walletQuote.digest,signedEnvelopeDigest:signed,
      admissionDigest:walletAdmission.admissionDigest,reportSha256:walletAdmission.reportSha256,archiveVersion:walletAdmission.archiveVersion,
      signedRequestDigest:walletDispatch.signedRequestDigest,bundlerScopeDigest:walletDispatch.bundlerScopeDigest,
      contractSetDigest:walletAdmission.contractSetDigest,firstProvider:walletAdmission.firstProvider,secondProvider:walletAdmission.secondProvider,
      nativeTransactionHash:'0x'+'6'.repeat(64),observedBlockTimestamp:walletAdmission.blockTimestamp,policyDigest:policy,
      eventRef:'eip155:8453/tx:0x'+'6'.repeat(64)+'/log:2',finalizedBlockHash:'0x'+'8'.repeat(64),releaseApprovalSetDigest:'0x'+'9'.repeat(64),
      approvalDigest:'7'.repeat(64),expiresAtMs:String(Date.now()+60_000),
      cost:{...cost,operationId:walletOp,executionRef:walletExecution,l1DataWei:'0',otherNetworkWei:'0'}};
    const stageWalletClose=(patch:Partial<typeof closure>={},login=walletStager)=>query(
      `SELECT orio_gas.stage_hosted_wallet_close('${JSON.stringify({...closure,...patch})}'::jsonb);`,login,database);
    assert.match(stageWalletClose({},walletCloser).stderr,/permission denied/);
    assert.match(stageWalletClose().stderr,/retained dispatch/);
    const walletClaim=claimWallet(walletDispatch);
    assert.equal(walletClaim.status,0,walletClaim.stderr);
    closure.observedBlockTimestamp=query(`SELECT floor(extract(epoch FROM claimed_at))
      FROM orio_gas.hosted_base_wallet_dispatch_claims WHERE transaction_id='${walletTx}';`,owner,database).stdout.trim();
    assert.match(stageWalletClose({signedRequestDigest:'9'.repeat(64)}).stderr,/retained dispatch/);
    assert.match(stageWalletClose({archiveVersion:'wrong-version'}).stderr,/retained dispatch/);
    assert.match(stageWalletClose({observedBlockTimestamp:String(Math.ceil(Number(walletDispatch.expiresAtMs)/1000))}).stderr,/retained dispatch/);
    assert.match(stageWalletClose({cost:{...closure.cost,outcome:'REVERT'}}).stderr,/successful EntryPoint-inclusive evidence/);
    assert.match(stageWalletClose({cost:{...closure.cost,executionWei:'2001'}}).stderr,/exceed the committed authorization/);
    assert.match(stageWalletClose({expiresAtMs:String(Date.now()-1000)}).stderr,/invalid wallet gas closure deadline/i);
    assert.match(stageWalletClose({nativeTransactionHash:accepted.nativeTransactionHash}).stderr,/invalid hosted wallet gas command/i);
    assert.match(stageWalletClose({nativeTransactionHash:accepted.nativeTransactionHash,
      eventRef:'eip155:8453/tx:'+accepted.nativeTransactionHash+'/log:2'}).stderr,/hosted_close_native_receipts_pkey/);
    assert.equal(query(counts,owner,database).stdout.trim(),'3|3|3|11');
    assert.equal(stageWalletClose().stdout.trim(),closure.approvalDigest);
    assert.equal(stageWalletClose().stdout.trim(),closure.approvalDigest);
    assert.match(stageWalletClose({policyDigest:'8'.repeat(64)}).stderr,/Conflicting hosted wallet gas command/);
    assert.match(stageWalletClose({expiresAtMs:String(Number(closure.expiresAtMs)+1000)}).stderr,/Conflicting hosted wallet gas approval/);
    const closeWallet=`SELECT orio_gas.apply_hosted_wallet_close('${closure.approvalDigest}');`;
    assert.match(query(closeWallet,walletStager,database).stderr,/permission denied/);
    // Simulate downtime past the first posting authorization without modifying the receipt or hold.
    const expireWallet=query(`BEGIN;
      ALTER TABLE orio_gas.hosted_wallet_close_approvals DISABLE TRIGGER immutable_wallet_close_approval;
      UPDATE orio_gas.hosted_wallet_close_approvals SET expires_at=clock_timestamp()-interval '1 second'
        WHERE approval_digest='${closure.approvalDigest}';
      ALTER TABLE orio_gas.hosted_wallet_close_approvals ENABLE TRIGGER immutable_wallet_close_approval;
      COMMIT;`,owner,database);
    assert.equal(expireWallet.status,0,expireWallet.stderr);
    assert.match(query(closeWallet,walletCloser,database).stderr,/approval expired before posting/);
    assert.equal(query(counts,owner,database).stdout.trim(),'3|3|3|11');
    const renewal={approvalDigest:'a'.repeat(63)+'8',expiresAtMs:String(Date.now()+60_000)};
    assert.match(stageWalletClose({...renewal,finalizedBlockHash:'0x'+'b'.repeat(64)}).stderr,/Conflicting hosted wallet gas command/);
    assert.equal(stageWalletClose(renewal).stdout.trim(),renewal.approvalDigest);
    const closeRenewed=`SELECT orio_gas.apply_hosted_wallet_close('${renewal.approvalDigest}');`;
    const walletSettled=query(closeRenewed,walletCloser,database);
    assert.equal(walletSettled.status,0,walletSettled.stderr);
    const refund=String(BigInt(walletQuote.maximumPaymentUnits)-1000n);
    const treasuryRelease=BigInt(walletQuote.maximumNetworkWei)-1000n;
    assert.deepEqual(JSON.parse(walletSettled.stdout),{status:'SETTLED',actualNetworkWei:'1000',chargeUnits:'1000',
      refundUnits:refund,remainderNumerator:'0',remainderDenominator:'1',reasons:[]});
    assert.equal(query(closeWallet,walletCloser,database).stdout,walletSettled.stdout);
    assert.equal(query(closeRenewed,walletCloser,database).stdout,walletSettled.stdout);
    assert.equal(query(`SELECT (SELECT count(*) FROM orio_gas.hosted_wallet_close_approvals),
      (SELECT count(*) FROM orio_gas.hosted_wallet_close_evidence);`,owner,database).stdout.trim(),'2|1');
    assert.equal(query(counts,owner,database).stdout.trim(),'4|4|3|13');
    assert.equal(units(companyRelayer),'241');
    assert.equal(units(walletAccounts.ethHeld),'0');
    assert.equal(units(accounts.ethAvailable),String(4919n+treasuryRelease));
    assert.equal(units(walletAccounts.prepaid),String(5900n+BigInt(refund)));
    assert.equal(units(walletAccounts.reimbursement),'2120');
  } finally {
    docker(['rm', '--force', name]);
  }
});
