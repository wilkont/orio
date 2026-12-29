/**
 * Defensive effective-grant readback for the ORIO public metadata reader.
 *
 * Authorization boundary: the operator CLI connects only to the pinned metadata
 * RDS host, database and reader user with the pinned CA, through the workload's
 * own createMetadataIamPool (short-lived RDS IAM token, verified TLS, one
 * connection, read-only session defaults). It reads catalog/session state only,
 * never application rows, and runs the unmodified assertMetadataReaderAuthority
 * guard. It does not read or attest the live Lambda, its IAM role, the API
 * Gateway or public responses.
 *
 * Failure behavior: every check runs in one explicit REPEATABLE READ READ ONLY
 * transaction that is always rolled back. A failed rollback discards the
 * connection. Any failure produces one generic error and no success receipt.
 * No internal error text, target, row, token or credential is emitted.
 */
import {createHash} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import type {Pool, PoolClient} from 'pg';
import {createMetadataIamPool, metadataDatabaseUser, metadataHost} from '../src/metadata-iam.ts';
import {assertMetadataReaderAuthority} from '../src/metadata-reader-authority.ts';

export interface MetadataReaderGrantSnapshot {
  readonly currentDatabaseMatchesPinned: true;
  readonly currentUserMatchesPinned: true;
  readonly sessionUserMatchesPinned: true;
  readonly tlsActive: true;
  readonly primaryServer: true;
  readonly transactionReadOnly: true;
  readonly repeatableReadSnapshot: true;
  readonly metadataReaderAuthorityGuard: 'PASSED';
}

const observationFailure = () => new Error('Metadata reader grant observation failed');
const roleOrDatabaseName = /^[a-z_][a-z0-9_]{0,62}(?![\s\S])/;

const sessionIdentitySql = `SELECT
  pg_catalog.current_database()::text = $1::text AS database_matches,
  CURRENT_USER::text = $2::text AS current_user_matches,
  SESSION_USER::text = $2::text AS session_user_matches,
  COALESCE((SELECT s.ssl FROM pg_catalog.pg_stat_ssl s WHERE s.pid = pg_catalog.pg_backend_pid()), false) AS tls_active,
  NOT pg_catalog.pg_is_in_recovery() AS primary_server,
  pg_catalog.current_setting('transaction_read_only') = 'on' AS transaction_read_only,
  pg_catalog.current_setting('transaction_isolation') = 'repeatable read' AS repeatable_read`;

interface SessionIdentityRow {
  database_matches: unknown; current_user_matches: unknown; session_user_matches: unknown;
  tls_active: unknown; primary_server: unknown; transaction_read_only: unknown; repeatable_read: unknown;
}

/**
 * Injectable snapshot: the CLI passes the pinned workload pool and names; tests pass
 * a fixture pool and fixture names. Returns only fixed booleans, never names or rows.
 */
export async function observeMetadataReaderGrants(
  pool: Pool,
  expected: Readonly<{database: string; user: string}>,
): Promise<MetadataReaderGrantSnapshot> {
  if (typeof expected?.database !== 'string' || typeof expected.user !== 'string'
    || !roleOrDatabaseName.test(expected.database) || !roleOrDatabaseName.test(expected.user)) throw observationFailure();
  let client: PoolClient;
  try { client = await pool.connect(); } catch { throw observationFailure(); }
  let passed = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SET LOCAL search_path=pg_catalog');
    const identity = await client.query<SessionIdentityRow>(sessionIdentitySql, [expected.database, expected.user]);
    const row = identity.rows[0];
    if (identity.rows.length !== 1 || !row || row.database_matches !== true || row.current_user_matches !== true
      || row.session_user_matches !== true || row.tls_active !== true || row.primary_server !== true
      || row.transaction_read_only !== true || row.repeatable_read !== true) throw observationFailure();
    // The exact guard the workload runs, on the same snapshot.
    await assertMetadataReaderAuthority(client);
    passed = true;
  } catch {
    passed = false;
  }
  let discard = false;
  try { await client.query('ROLLBACK'); } catch { discard = true; }
  try { client.release(discard); } catch { discard = true; }
  if (!passed || discard) throw observationFailure();
  const snapshot: MetadataReaderGrantSnapshot = {
    currentDatabaseMatchesPinned: true, currentUserMatchesPinned: true, sessionUserMatchesPinned: true,
    tlsActive: true, primaryServer: true, transactionReadOnly: true, repeatableReadSnapshot: true,
    metadataReaderAuthorityGuard: 'PASSED',
  };
  return Object.freeze(snapshot);
}

const pinnedDatabase = 'orio_control';
const pinnedCa = new URL('../config/rds-ca.pem', import.meta.url);
const maxCaBytes = 1024 * 1024;
const maxReceiptBytes = 4096;
const observationTimeoutMillis = 30000;
const sha256Pattern = /^[a-f0-9]{64}(?![\s\S])/;

function parseArguments(argv: readonly string[]): {bindingReceiptSha256: string | null} {
  if (argv[0] !== '--observe') throw new Error('usage');
  if (argv.length === 1) return {bindingReceiptSha256: null};
  const digest = argv[2];
  if (argv.length === 3 && argv[1] === '--binding-receipt-sha256' && typeof digest === 'string' && sha256Pattern.test(digest)) {
    return {bindingReceiptSha256: digest};
  }
  throw new Error('usage');
}

async function readPinnedCa(): Promise<Uint8Array> {
  const info = await stat(pinnedCa);
  if (!info.isFile() || info.size > maxCaBytes) throw observationFailure();
  const bytes = await readFile(pinnedCa);
  if (bytes.length > maxCaBytes) throw observationFailure();
  return bytes;
}

async function main(argv: readonly string[]): Promise<string> {
  const {bindingReceiptSha256} = parseArguments(argv);
  const ca = await readPinnedCa();
  // Fixed workload configuration only; the configuration guard still refuses
  // inherited database URLs, passwords and disabled TLS verification.
  const env: Readonly<Record<string, string | undefined>> = Object.freeze({
    AWS_REGION: 'us-east-1',
    AWS_LAMBDA_FUNCTION_NAME: 'orio-spc-3-protocol-metadata',
    ORIO_METADATA_MODE: 'READ_ONLY_IAM',
    ORIO_DATABASE_HOST: metadataHost,
    ORIO_DATABASE_NAME: pinnedDatabase,
    ORIO_DATABASE_USER: metadataDatabaseUser,
    ORIO_DATABASE_URL: process.env.ORIO_DATABASE_URL,
    PGPASSWORD: process.env.PGPASSWORD,
    NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
  });
  const {pool} = createMetadataIamPool(env, ca);
  const observedAt = new Date().toISOString();
  let checks: MetadataReaderGrantSnapshot;
  try {
    checks = await observeMetadataReaderGrants(pool, {database: pinnedDatabase, user: metadataDatabaseUser});
  } finally {
    await pool.end();
  }
  const receipt = JSON.stringify({
    schema: 'orio.metadata_reader_effective_grants.v1',
    observedAt,
    completedAt: new Date().toISOString(),
    caSha256: createHash('sha256').update(ca).digest('hex'),
    evidenceScope: 'EFFECTIVE_DATABASE_SESSION_AND_GRANTS_ONLY',
    checks,
    notAttested: ['LIVE_LAMBDA_EXECUTION_ROLE_IAM', 'LIVE_LAMBDA_PACKAGE_OR_CONFIGURATION', 'API_GATEWAY_BINDING', 'PUBLIC_RESPONSES'],
    correlation: bindingReceiptSha256 === null ? null : {
      metadataReleaseBindingReceiptSha256: bindingReceiptSha256,
      suppliedBy: 'OPERATOR',
      verifiedByThisCommand: false,
      approval: false,
    },
    financialExecutionEnabled: false,
    deploymentAuthorized: false,
  }, null, 2);
  if (Buffer.byteLength(receipt) > maxReceiptBytes) throw observationFailure();
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const refuse = (message: string) => {
    console.error(message);
    process.exitCode = 1;
  };
  const deadline = setTimeout(() => {
    refuse('Metadata reader grant observation refused.');
    process.exit(1);
  }, observationTimeoutMillis);
  try {
    const receipt = await main(process.argv.slice(2));
    console.log(receipt);
  } catch (error) {
    refuse(error instanceof Error && error.message === 'usage'
      ? 'Usage: node scripts/verify-metadata-reader-grants.ts --observe [--binding-receipt-sha256 <independent-sha256>]'
      : 'Metadata reader grant observation refused.');
  } finally {
    clearTimeout(deadline);
  }
}
