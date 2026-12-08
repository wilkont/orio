import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { baseLedgerExecutionIdentities } from './base-ledger-policy.ts';
import { chainObject } from './chain-evidence.ts';
import { metadataCaSha256 } from './metadata-iam.ts';

const identity = baseLedgerExecutionIdentities.installer;
const region = 'us-east-1';
const database = 'orio_base_ledger';
const functionArnPrefix = `arn:aws:lambda:${region}:720232346199:function:${identity.function}:`;
const digest = /^[a-f0-9]{64}(?![\s\S])/;
const isDigest = (value: unknown): value is string => typeof value === 'string' && digest.test(value) && value !== '0'.repeat(64);
const version = /^[1-9][0-9]{0,11}(?![\s\S])/;

export function baseLedgerInstallerConfiguration(env: Readonly<Record<string, string | undefined>>, ca: Uint8Array) {
  const host = env.ORIO_DATABASE_HOST;
  const functionVersion = env.AWS_LAMBDA_FUNCTION_VERSION;
  const authorizationId = env.ORIO_LEDGER_INSTALL_AUTHORIZATION_ID;
  const authorizationDigest = env.ORIO_LEDGER_INSTALL_AUTHORIZATION_DIGEST;
  if (env.AWS_REGION !== region || env.AWS_LAMBDA_FUNCTION_NAME !== identity.function ||
      !functionVersion || !version.test(functionVersion) || env.ORIO_LEDGER_MODE !== 'BASE_LEDGER_INSTALL_BOUND' ||
      env.ORIO_DATABASE_NAME !== database || env.ORIO_DATABASE_USER !== identity.login ||
      !host || !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(host) ||
      !isDigest(authorizationId) || !isDigest(authorizationDigest) ||
      ['PGHOST', 'PGHOSTADDR', 'PGOPTIONS', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGSSLMODE', 'DATABASE_URL',
        'ORIO_DATABASE_URL'].some(key => env[key] !== undefined) || env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      createHash('sha256').update(ca).digest('hex') !== metadataCaSha256)
    throw Error('Invalid bound Base ledger installer configuration');
  return Object.freeze({ host, database, user: identity.login, port: 5432 as const,
    functionVersionArn: functionArnPrefix + functionVersion, authorizationId, authorizationDigest });
}

type Binding = Pick<ReturnType<typeof baseLedgerInstallerConfiguration>, 'functionVersionArn' | 'authorizationId' | 'authorizationDigest'>;

/** Fixed private command. A caller cannot select a role, permit, SQL or database. */
export function createBaseLedgerInstallerHandler(binding: Binding, connect: () => Promise<Pick<PoolClient, 'query' | 'release'>>) {
  return async (event: unknown, context?: { invokedFunctionArn?: string }) => {
    if (!event || typeof event !== 'object' || Object.getPrototypeOf(event) !== Object.prototype ||
        Reflect.ownKeys(event).length !== 1 || !Object.hasOwn(event, 'action') ||
        Reflect.get(event, 'action') !== 'consume-bound-base-ledger-install' ||
        context?.invokedFunctionArn !== binding.functionVersionArn)
      return { ok: false as const, error: 'BASE_LEDGER_INSTALL_REQUEST_REJECTED' };

    let client: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      client = await connect();
      await client.query('BEGIN');
      const session = (await client.query<{ database: string; login: string; active: string; tls: boolean }>(`SELECT
        current_database() AS database, session_user AS login, current_user AS active,
        coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls`)).rows[0];
      if (session?.database !== database || session.login !== identity.login || session.active !== identity.login || session.tls !== true)
        throw Error('Unexpected Base ledger installer database session');
      const result = await client.query<{ receipt: unknown }>('SELECT orio_autonomous.consume_bound_base_install() AS receipt');
      const receipt = chainObject(result.rows[0]?.receipt);
      if (result.rowCount !== 1 || Object.keys(receipt).sort().join(',') !==
          'authorizationDigest,authorizationId,financialExecutionEnabled,installedAtMs,readbackDigest,status' ||
          receipt.status !== 'HOSTED_BASE_LEDGER_INSTALL_RECORDED' || receipt.authorizationId !== binding.authorizationId ||
          receipt.authorizationDigest !== binding.authorizationDigest || !isDigest(receipt.readbackDigest) ||
          typeof receipt.installedAtMs !== 'string' || !/^[1-9][0-9]{0,15}(?![\s\S])/.test(receipt.installedAtMs) ||
          receipt.financialExecutionEnabled !== false)
        throw Error('Unexpected Base ledger installation receipt');
      if ((await client.query('COMMIT')).command !== 'COMMIT') throw Error('Missing installation commit acknowledgement');
      return { ok: true as const, status: 'BASE_LEDGER_INSTALL_COMMITTED', authorizationId: binding.authorizationId,
        receiptSha256: createHash('sha256').update(JSON.stringify([receipt.authorizationId, receipt.authorizationDigest,
          receipt.readbackDigest, receipt.installedAtMs])).digest('hex'), financialExecutionEnabled: false as const };
    } catch {
      if (client) { try { await client.query('ROLLBACK'); } catch { /* Reconcile any ambiguous commit externally. */ } }
      return { ok: false as const, error: 'BASE_LEDGER_INSTALL_RECONCILIATION_REQUIRED' };
    } finally {
      client?.release();
    }
  };
}

export function createBaseLedgerInstallerRuntime(env: Readonly<Record<string, string | undefined>>, ca: Uint8Array) {
  const config = baseLedgerInstallerConfiguration(env, ca);
  const { host, port, user } = config;
  const signer = new Signer({ hostname: host, port, username: user, region });
  const pool = new Pool({ host, port, user, database, password: () => signer.getAuthToken(), max: 1,
    ssl: { ca: Buffer.from(ca).toString('utf8'), rejectUnauthorized: true },
    connectionTimeoutMillis: 12_000, idleTimeoutMillis: 10_000, query_timeout: 8_000,
    options: '-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000' });
  pool.on('error', () => console.error('Bound Base ledger installer database connection unavailable'));
  return createBaseLedgerInstallerHandler(config, () => pool.connect());
}
