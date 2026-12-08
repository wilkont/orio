import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { reviewedAutonomousSql, autonomousSqlSha256 } from '../src/autonomous-bootstrap.ts';
import { readReviewedLedgerMigrations } from '../src/hosted-upgrade.ts';

const preflight = `BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$ BEGIN
  IF current_database() <> 'orio_base_ledger'
     OR current_user <> 'orio_base_admin' OR session_user <> current_user
     OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
     OR pg_is_in_recovery()
     OR NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rds_iam' AND NOT rolcanlogin AND NOT rolsuper)
     OR NOT EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = current_user::regrole)
     OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
     OR EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','pg_toast','information_schema','public')
                AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%')
     OR EXISTS (SELECT FROM pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid WHERE n.nspname = 'public')
     OR EXISTS (SELECT FROM pg_namespace n JOIN pg_proc p ON p.pronamespace = n.oid WHERE n.nspname = 'public')
     OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('orio_ledger_runtime','orio_base_ledger_worker',
           'orio_base_ledger_install_worker','orio_base_ledger_import','orio_base_ledger_installer')) THEN
    RAISE EXCEPTION 'Fresh private Base ledger preflight rejected';
  END IF;
  REVOKE CONNECT, TEMPORARY ON DATABASE orio_base_ledger FROM PUBLIC;
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
END $$;
`;

const postflight = `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state = 'DEPOSIT_PAUSED' AND election_id IS NULL)
     OR NOT EXISTS (SELECT FROM orio_ledger.chain_head WHERE singleton AND sequence = 0 AND event_hash = repeat('0',64))
     OR EXISTS (SELECT FROM orio_ledger.journals)
     OR EXISTS (SELECT FROM orio_ledger.accounts)
     OR EXISTS (SELECT FROM orio_ledger.outbox)
     OR EXISTS (SELECT FROM orio_settlement.receipt_claims)
     OR EXISTS (SELECT FROM orio_autonomous.deployments)
     OR EXISTS (SELECT FROM orio_autonomous.facts)
     OR EXISTS (SELECT FROM orio_monetary.deployments)
     OR EXISTS (SELECT FROM orio_gas.signing_preparations)
     OR encode(orio_ledger.digest('abc','sha256'),'hex') <> 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
     OR has_function_privilege('orio_ledger_runtime','orio_ledger.digest(bytea,text)','EXECUTE')
     OR has_function_privilege('orio_ledger_runtime','orio_ledger.digest(text,text)','EXECUTE')
     OR has_schema_privilege('orio_ledger_runtime','orio_autonomous','USAGE')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'orio_ledger_runtime' AND NOT rolcanlogin)
     OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
                WHERE m.roleid = 'orio_ledger_runtime'::regrole AND r.rolname <> current_user) THEN
    RAISE EXCEPTION 'Base ledger opening state or runtime isolation failed';
  END IF;
END $$;
COMMIT;
`;

const extensionStatement = 'CREATE EXTENSION pgcrypto WITH SCHEMA orio_ledger;';
const privateDigests = `CREATE FUNCTION orio_ledger.digest(data bytea, algorithm text) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$ BEGIN
  IF algorithm <> 'sha256' THEN RAISE EXCEPTION 'Unsupported ledger digest algorithm'; END IF;
  RETURN pg_catalog.sha256(data);
END $$;
CREATE FUNCTION orio_ledger.digest(data text, algorithm text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT orio_ledger.digest(convert_to(data,'UTF8'), algorithm)
$$;`;

/** Produces reviewable SQL offline. The caller authorizes and pins the physical RDS target separately. */
export async function prepareBaseLedgerSchema() {
  const [migrations, autonomous] = await Promise.all([
    readReviewedLedgerMigrations(new URL('../migrations/', import.meta.url),
      new URL('../config/hosted-upgrade-checksums.json', import.meta.url)),
    reviewedAutonomousSql(),
  ]);
  const genesis = migrations[0];
  if (!genesis || genesis.body.split(extensionStatement).length !== 2 || migrations.at(-1)?.file !== '019_managed_digest_permissions.sql')
    throw Error('Unexpected fresh ledger migration sources');
  // Retain the existing byte semantics without granting access to provider-owned pgcrypto functions.
  const plans = [{ ...genesis, file: '001_ledger.sql (private PostgreSQL SHA-256 variant)',
    body: genesis.body.replace(extensionStatement, () => privateDigests) }, ...migrations.slice(1, -1),
    { file: '022_autonomous_settlement.sql', sha256: autonomousSqlSha256, body: autonomous }];
  const sql = [preflight, ...plans.map(entry => `-- ${entry.file} ${entry.sha256}\n${entry.body.trim()}`), postflight].join('\n\n');
  return { sql, receipt: {
    status: 'OFFLINE_BASE_LEDGER_SCHEMA_PREPARED', database: 'orio_base_ledger',
    administrator: 'orio_base_admin', sha256: createHash('sha256').update(sql).digest('hex'),
    migrations: plans.map(({ file, sha256 }) => ({ file, sourceSha256: sha256 })),
    digestImplementation: 'PRIVATE_PG_CATALOG_SHA256',
    sqlExecuted: false, workerLoginCreated: false, financialExecutionEnabled: false,
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [output] = process.argv.slice(2);
    if (process.argv.length !== 3 || !output?.endsWith('.sql')) throw Error('Supply one new SQL file path');
    const { sql, receipt } = await prepareBaseLedgerSchema();
    await writeFile(output, sql, { flag: 'wx', mode: 0o600 });
    await writeFile(output + '.json', JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: receipt.status, sha256: receipt.sha256 }));
  } catch {
    console.error('Offline Base ledger schema preparation failed.');
    process.exitCode = 1;
  }
}
