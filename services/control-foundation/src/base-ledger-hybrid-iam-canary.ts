import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Client } from 'pg';
import { metadataCaSha256 } from './metadata-iam.ts';

const region = 'us-east-1';
const database = 'orio_base_pq_iam';
const user = 'orio_base_pq_iam_probe';
const frozenArn = 'arn:aws:lambda:us-east-1:720232346199:function:';
const runtimeName = /^orio-base-ledger-pq-iam-[a-f0-9]{8}(?![\s\S])/;
const directHost = /^orio-base-ledger-pq-iam-[a-f0-9]{8}\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/;
const versionPattern = /^[1-9][0-9]{0,11}(?![\s\S])/;
const denied = { ok: false, error: 'HYBRID_IAM_PROBE_REJECTED' } as const;
const failed = { ok: false, error: 'HYBRID_IAM_PROBE_FAILED' } as const;
const success = {
  ok: true, databaseVersion: '18.7', protocol: 'TLSv1.3', keyExchange: 'X25519MLKEM768',
  readOnly: true, financialExecutionEnabled: false,
} as const;

type Session = { version: string; protocol: string; read_only: boolean; scoped: boolean };
type Invocation = { invokedFunctionArn?: string };

export function hybridIamCanaryTarget(env: Readonly<Record<string, string | undefined>>) {
  const { AWS_LAMBDA_FUNCTION_NAME: name, AWS_LAMBDA_FUNCTION_VERSION: version, ORIO_DATABASE_HOST: host } = env;
  if (env.AWS_REGION !== region || !name || !runtimeName.test(name) || !version || !versionPattern.test(version) ||
      !host || !directHost.test(host) || !host.startsWith(name + '.') ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      ['PGHOST', 'PGHOSTADDR', 'PGOPTIONS', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGSSLMODE',
        'DATABASE_URL', 'ORIO_DATABASE_URL'].some(key => env[key] !== undefined))
    throw Error('Invalid isolated hybrid IAM canary target');
  return { host, arn: frozenArn + name + ':' + version };
}

export function createHybridIamCanaryHandler(arn: string, observeSession: () => Promise<Session | undefined>) {
  return async (event: unknown, context?: Invocation) => {
    if (!event || typeof event !== 'object' || Object.getPrototypeOf(event) !== Object.prototype ||
        Reflect.ownKeys(event).length !== 1 || !Object.hasOwn(event, 'action') ||
        Reflect.get(event, 'action') !== 'verify-hybrid-iam-session' || context?.invokedFunctionArn !== arn)
      return { ...denied };
    try {
      const row = await observeSession();
      if (!row || row.version !== '180007' || row.protocol !== 'TLSv1.3' ||
          row.read_only !== true || row.scoped !== true) return { ...failed };
      return { ...success };
    } catch {
      return { ...failed };
    }
  };
}

/** Run a metadata-only session with an RDS IAM token and a certificate-verified hybrid handshake. */
export function createHybridIamCanaryRuntime(env: Readonly<Record<string, string | undefined>>, ca: Uint8Array) {
  const { host, arn } = hybridIamCanaryTarget(env);
  if (createHash('sha256').update(ca).digest('hex') !== metadataCaSha256)
    throw Error('Invalid isolated hybrid IAM canary CA');
  const signer = new Signer({ hostname: host, port: 5432, username: user, region });
  return createHybridIamCanaryHandler(arn, async () => {
    const client = new Client({ host, port: 5432, database, user, password: () => signer.getAuthToken(),
      connectionTimeoutMillis: 6000, query_timeout: 5000,
      ssl: { ca: Buffer.from(ca).toString('utf8'), rejectUnauthorized: true,
        minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' },
      options: '-c default_transaction_read_only=on -c search_path=pg_catalog -c statement_timeout=4000' });
    try {
      await client.connect();
      const { rows } = await client.query<Session>(`SELECT current_setting('server_version_num') AS version,
        ssl.version AS protocol,
        current_setting('transaction_read_only') = 'on' AS read_only,
        (current_database() = $1 AND current_user = $2 AND session_user = $2
          AND pg_has_role($2, 'rds_iam', 'MEMBER')
          AND has_database_privilege($2, $1, 'CONNECT')
          AND NOT has_database_privilege($2, $1, 'TEMP,CREATE')
          AND r.rolcanlogin AND NOT (r.rolinherit OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb
                                    OR r.rolreplication OR r.rolbypassrls)) AS scoped
        FROM pg_catalog.pg_stat_ssl ssl CROSS JOIN pg_catalog.pg_roles r
        WHERE ssl.pid = pg_backend_pid() AND ssl.ssl AND r.rolname = $2`, [database, user]);
      return rows.length === 1 ? rows[0] : undefined;
    } finally {
      await client.end();
    }
  });
}
