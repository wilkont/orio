import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const sourcePins = [
  { file: '025_base_ledger_local_scope.sql', sha256: '137a56b2852c7bb727a388fea2b0c41135d689f10efc763aaa4d1845168b2cac', databaseGuards: 1 },
  { file: '026_base_ledger_local_install.sql', sha256: 'fcf90058828294f45b2d9dd2ec3605c9188e5d794c9997259a04d535c754889f', databaseGuards: 3 },
];
const opening = `BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$ BEGIN
  IF current_database() <> 'orio_base_ledger'
     OR current_user <> 'orio_base_admin' OR session_user <> current_user
     OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999 OR pg_is_in_recovery()
     OR NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
     OR NOT EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = current_user::regrole)
     OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
     OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('orio_base_ledger_worker','orio_base_ledger_install_worker',
            'orio_base_ledger_import','orio_base_ledger_installer')) THEN
    RAISE EXCEPTION 'Private Base ledger access preflight rejected';
  END IF;
  IF NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state = 'DEPOSIT_PAUSED' AND election_id IS NULL)
     OR NOT EXISTS (SELECT FROM orio_ledger.chain_head WHERE singleton AND sequence = 0 AND event_hash = repeat('0',64))
     OR EXISTS (SELECT FROM orio_autonomous.deployments)
     OR EXISTS (SELECT FROM orio_autonomous.facts)
     OR EXISTS (SELECT FROM orio_settlement.receipt_claims)
     OR EXISTS (SELECT FROM orio_ledger.journals) THEN
    RAISE EXCEPTION 'Base ledger access requires the paused empty schema';
  END IF;
END $$;`;

const closing = `CREATE TABLE orio_autonomous.base_writer_evidence (
  authorization_id text PRIMARY KEY REFERENCES orio_autonomous.base_install_commands(authorization_id),
  activation_archive bytea NOT NULL CHECK (octet_length(activation_archive) BETWEEN 1 AND 1048576),
  activation_archive_sha256 text NOT NULL CHECK (activation_archive_sha256 = encode(sha256(activation_archive),'hex')),
  runtime_manifest bytea NOT NULL CHECK (octet_length(runtime_manifest) BETWEEN 1 AND 65536),
  runtime_manifest_sha256 text NOT NULL CHECK (runtime_manifest_sha256 = encode(sha256(runtime_manifest),'hex')),
  first_provider text NOT NULL CHECK (first_provider ~ '^[a-z0-9]([a-z0-9.-]{0,125}[a-z0-9])?$'),
  second_provider text NOT NULL CHECK (second_provider ~ '^[a-z0-9]([a-z0-9.-]{0,125}[a-z0-9])?$' AND second_provider <> first_provider)
);
CREATE TRIGGER immutable_base_writer_evidence BEFORE UPDATE OR DELETE ON orio_autonomous.base_writer_evidence
  FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_base_writer_evidence_truncate BEFORE TRUNCATE ON orio_autonomous.base_writer_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
REVOKE ALL ON orio_autonomous.base_writer_evidence FROM PUBLIC;

CREATE FUNCTION orio_autonomous.base_writer_scope() RETURNS TABLE (
  authorization_id text, activation_archive bytea, activation_archive_sha256 text, runtime_manifest bytea,
  runtime_manifest_sha256 text, first_provider text, second_provider text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.authorization_id,e.activation_archive,e.activation_archive_sha256,e.runtime_manifest,
    e.runtime_manifest_sha256,e.first_provider,e.second_provider
  FROM orio_autonomous.base_release_binding() b
  JOIN orio_autonomous.base_install_commands c ON c.deployment_id=b.deployment_id
  JOIN orio_autonomous.base_writer_evidence e ON e.authorization_id=c.authorization_id
  WHERE e.runtime_manifest_sha256=b.contract_set_digest
$$;
REVOKE ALL ON FUNCTION orio_autonomous.base_writer_scope() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orio_autonomous.base_writer_scope() TO orio_base_ledger_import;

CREATE ROLE orio_base_ledger_worker NOLOGIN INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL;
CREATE ROLE orio_base_ledger_install_worker NOLOGIN INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD NULL;
GRANT orio_base_ledger_import TO orio_base_ledger_worker;
GRANT orio_base_ledger_installer TO orio_base_ledger_install_worker;
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('orio_base_ledger_worker','orio_base_ledger_install_worker')
       AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
            OR pg_has_role(rolname,'rds_iam','MEMBER') OR has_database_privilege(rolname,current_database(),'CONNECT,TEMP,CREATE')))
     OR EXISTS (SELECT FROM orio_autonomous.base_install_commands)
     OR EXISTS (SELECT FROM orio_autonomous.base_install_receipts)
     OR EXISTS (SELECT FROM orio_autonomous.base_import_bindings)
     OR EXISTS (SELECT FROM orio_autonomous.base_writer_evidence) THEN
    RAISE EXCEPTION 'Base ledger roles must remain disconnected and unbound';
  END IF;
END $$;
COMMIT;
`;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Derive the paused hosted role artifact from exact rehearsed source bytes. */
export async function prepareBaseLedgerAccess() {
  const sources = await Promise.all(sourcePins.map(async pin => {
    const source = (await readFile(new URL('../pending-migrations/' + pin.file, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
    const body = /^BEGIN;([\s\S]*)COMMIT;\s*$/.exec(source)?.[1];
    if (hash(source) !== pin.sha256 || !body || body.split('orio_base_ledger_qualification').length !== pin.databaseGuards + 1)
      throw Error('Unexpected Base ledger access source');
    return `-- Derived from ${pin.file} ${pin.sha256}\n` + body.trim()
      .replaceAll('orio_base_ledger_qualification', 'orio_base_ledger')
      .replaceAll('the isolated local qualification database', 'the dedicated production ledger database')
      .replace('LOCAL_BASE_LEDGER_INSTALL_RECORDED', 'HOSTED_BASE_LEDGER_INSTALL_RECORDED');
  }));
  const sql = [opening, ...sources, closing].join('\n\n');
  return { sql, receipt: { status: 'OFFLINE_PAUSED_BASE_LEDGER_ACCESS_PREPARED', sha256: hash(sql),
    database: 'orio_base_ledger', administrator: 'orio_base_admin', sourcePins,
    installerLoginEnabled: false, writerLoginEnabled: false, sqlExecuted: false, financialExecutionEnabled: false } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [output] = process.argv.slice(2);
    if (process.argv.length !== 3 || !output?.endsWith('.sql')) throw Error('Supply one new SQL output path');
    const { sql, receipt } = await prepareBaseLedgerAccess();
    await writeFile(output, sql, { flag: 'wx', mode: 0o600 });
    await writeFile(output + '.json', JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: receipt.status, sha256: receipt.sha256 }));
  } catch {
    console.error('Offline Base ledger access preparation failed.');
    process.exitCode = 1;
  }
}
