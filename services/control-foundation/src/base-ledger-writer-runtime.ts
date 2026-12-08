import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { AutonomousSettlement, hostedBaseLedgerDatabase } from './autonomous-settlement.ts';
import { AutonomousImportWorker } from './autonomous-import-worker.ts';
import { baseLedgerExecutionIdentities } from './base-ledger-policy.ts';
import { metadataCaSha256 } from './metadata-iam.ts';

const identity = baseLedgerExecutionIdentities.writer;
const region = 'us-east-1';
const digest = /^[a-f0-9]{64}(?![\s\S])/;
const arn = `arn:aws:lambda:${region}:720232346199:function:${identity.function}:`;

export function baseLedgerWriterConfiguration(env: Readonly<Record<string, string | undefined>>, ca: Uint8Array) {
  const host = env.ORIO_DATABASE_HOST;
  const functionVersion = env.AWS_LAMBDA_FUNCTION_VERSION;
  const authorizationId = env.ORIO_LEDGER_INSTALL_AUTHORIZATION_ID;
  if (env.AWS_REGION !== region || env.AWS_LAMBDA_FUNCTION_NAME !== identity.function ||
      !functionVersion || !/^[1-9][0-9]{0,11}(?![\s\S])/.test(functionVersion) || env.ORIO_LEDGER_MODE !== 'BASE_LEDGER_PAUSED' ||
      env.ORIO_DATABASE_NAME !== hostedBaseLedgerDatabase || env.ORIO_DATABASE_USER !== identity.login ||
      !host || !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(host) ||
      !authorizationId || !digest.test(authorizationId) || authorizationId === '0'.repeat(64) ||
      ['PGHOST', 'PGHOSTADDR', 'PGOPTIONS', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGSSLMODE', 'DATABASE_URL',
        'ORIO_DATABASE_URL'].some(key => env[key] !== undefined) || env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      createHash('sha256').update(ca).digest('hex') !== metadataCaSha256)
    throw Error('Invalid bound Base ledger writer configuration');
  return Object.freeze({ host, port: 5432 as const, user: identity.login,
    versionArn: arn + functionVersion, authorizationId });
}

type Invocation = { invokedFunctionArn?: string; getRemainingTimeInMillis?: () => number };
type StepResult = Awaited<ReturnType<AutonomousImportWorker['step']>>;
const singleAction = 'import-finalized-base-step';
const batchAction = 'import-finalized-base-batch';
const maximumSteps = 8;
const rejected = { ok: false, error: 'BASE_LEDGER_WRITE_REQUEST_REJECTED' } as const;
const reconciliationRequired = { ok: false, error: 'BASE_LEDGER_IMPORT_RECONCILIATION_REQUIRED' } as const;

/** Run ordered steps under the published version after an operations-controlled resume. */
export function createBaseLedgerWriterHandler(versionArn: string, importStep: () => Promise<StepResult>) {
  return async (event: unknown, context?: Invocation) => {
    if (!event || typeof event !== 'object' || Object.getPrototypeOf(event) !== Object.prototype ||
        Reflect.ownKeys(event).length !== 1 || !Object.hasOwn(event, 'action') || context?.invokedFunctionArn !== versionArn)
      return { ...rejected };
    const action = Reflect.get(event, 'action');
    if (action !== singleAction && action !== batchAction) return { ...rejected };
    const hasTime = () => {
      const remaining = context.getRemainingTimeInMillis?.();
      return typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 60_000;
    };
    let completedSteps = 0;
    let lastConfirmed: StepResult | null = null;
    try {
      if (!hasTime()) return { ...rejected };
      if (action === singleAction) {
        const { state, throughBlock } = await importStep();
        return { ok: true as const, state, throughBlock, financialExecutionEnabledByWorker: false as const };
      }
      let stop: 'STEP_LIMIT' | 'TIME_BUDGET' | 'WAITING' = 'STEP_LIMIT';
      while (completedSteps < maximumSteps) {
        if (completedSteps && !hasTime()) {
          stop = 'TIME_BUDGET';
          break;
        }
        const { state, throughBlock } = await importStep();
        lastConfirmed = { state, throughBlock };
        completedSteps++;
        if (state === 'WAITING') {
          stop = 'WAITING';
          break;
        }
      }
      return { ok: true as const, completedSteps, stop, lastConfirmed, financialExecutionEnabledByWorker: false as const };
    } catch {
      if (action === singleAction) return { ...reconciliationRequired };
      return { ...reconciliationRequired, completedSteps, lastConfirmed, financialExecutionEnabledByWorker: false as const };
    }
  };
}

export function createBaseLedgerWriterRuntime(env: Readonly<Record<string, string | undefined>>, ca: Uint8Array) {
  const config = baseLedgerWriterConfiguration(env, ca);
  const { host, user, port } = config;
  const signer = new Signer({ hostname: host, username: user, port, region });
  const pool = new Pool({ host, port, user, database: hostedBaseLedgerDatabase,
    password: () => signer.getAuthToken(), max: 1, ssl: { ca: Buffer.from(ca).toString('utf8'), rejectUnauthorized: true },
    connectionTimeoutMillis: 12_000, idleTimeoutMillis: 10_000, query_timeout: 16_000,
    options: '-c search_path=pg_catalog -c statement_timeout=10000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=45000' });
  pool.on('error', () => console.error('Bound Base ledger writer database connection unavailable'));
  return createBaseLedgerWriterHandler(config.versionArn, async () => {
    const { first, second, deployment, target } = await AutonomousSettlement.forHostedBaseWriter(pool, config.authorizationId);
    return new AutonomousImportWorker(first, second, deployment, target, 200n).step();
  });
}
