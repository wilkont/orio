import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import { GasControls, gasAccounts } from '../src/gas-controls.ts';
import { gasDigest, quoteGas } from '../src/gas-policy.ts';
import { ControlLedger } from '../src/ledger.ts';

const evidence = 'a'.repeat(64);
const migrations = ['001_ledger.sql', '008_gas_controls.sql',
  '009_gas_execution_bindings.sql', '018_protected_gas_signing.sql'];

test('disposable database restore preserves its checkpoint and settles a pending gas charge once', async () => {
  const name = process.env.ORIO_TEST_CONTAINER ?? '';
  if (!/^orio-control-test-[a-f0-9-]{36}$/.test(name)) throw new Error('Use the disposable PostgreSQL test harness');
  const rootUrl = new URL(process.env.ORIO_TEST_DATABASE_URL ?? 'about:blank');
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  if (rootUrl.protocol !== 'postgresql:' || rootUrl.hostname !== '127.0.0.1' ||
    rootUrl.username !== 'postgres' || rootUrl.pathname !== '/orio_test' || rootUrl.search || rootUrl.hash ||
    docker('port', name, '5432') !== '127.0.0.1:' + rootUrl.port ||
    docker('inspect', '--format', '{{range .Mounts}}{{.Type}} {{.Destination}}{{end}}', name) !== 'tmpfs /var/lib/postgresql/data') {
    throw new Error('Recovery drill requires the disposable loopback tmpfs database');
  }
  const unique = 'orio_recovery_' + randomUUID().replaceAll('-', '');
  const from = unique + '_src', to = unique + '_dst', role = unique + '_rt';
  const root = new Pool({connectionString: rootUrl.href});
  const opened: Pool[] = [], databases: string[] = [];
  async function create(database: string) {
    await root.query('CREATE DATABASE ' + database);
    databases.push(database);
    const url = new URL(rootUrl);
    url.pathname = '/' + database;
    const pool = new Pool({connectionString: url.href, application_name: database + '_primary'});
    opened.push(pool);
    return pool;
  }
  async function snapshot(pool: Pool) {
    const reservations = await pool.query(`SELECT r.transaction_id, to_jsonb(r) AS reservation,
      to_jsonb(s) AS submission, to_jsonb(x) AS cost, to_jsonb(c) AS closure
      FROM orio_gas.reservations r
      LEFT JOIN orio_gas.submissions s ON s.transaction_id=r.transaction_id
      LEFT JOIN orio_gas.costs x ON x.transaction_id=s.transaction_id AND x.operation_id=s.operation_id
      LEFT JOIN orio_gas.closures c ON c.transaction_id=r.transaction_id
      ORDER BY r.transaction_id, s.operation_id`);
    return { balances: await new ControlLedger(pool).balances(), reservations: reservations.rows };
  }
  async function raceOnRestoredReservation<T>(
    pool: Pool, transactionId: string, requests: [() => Promise<T>, () => Promise<T>],
  ) {
    const blocker = await pool.connect();
    let pending: Promise<[T, T]>;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT transaction_id FROM orio_gas.reservations WHERE transaction_id=$1 FOR UPDATE', [transactionId]);
      pending = Promise.all([requests[0](), requests[1]()]);
      // Attach a rejection handler while the barrier is still checking both workers.
      void pending.catch(() => {});
      let waitingWorkers = 0;
      for (let attempt = 0; attempt < 100; attempt++) {
        const {rows} = await root.query<{waiting: number}>(`SELECT count(DISTINCT application_name)::int AS waiting
          FROM pg_stat_activity
          WHERE datname=$1 AND application_name IN ($2,$3) AND wait_event_type='Lock'
            AND query LIKE 'SELECT * FROM orio_gas.reservations%FOR UPDATE'`, [to, to + '_primary', to + '_secondary']);
        waitingWorkers = rows[0]!.waiting;
        if (waitingWorkers === requests.length) break;
        await setTimeout(50);
      }
      assert.equal(waitingWorkers, requests.length, 'Both restored workers must reach the reservation lock');
    } finally {
      try { await blocker.query('ROLLBACK'); }
      finally { blocker.release(); }
    }
    return pending;
  }
  try {
    const source = await create(from);
    const restored = await create(to);
    for (const migration of migrations) {
      await source.query((await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8'))
        .replaceAll('orio_ledger_runtime', role));
    }
    const ledger = new ControlLedger(source), gas = new GasControls(source);
    const time = Date.now();
    const quote = (id: string) => quoteGas({transactionId: id, ownerRef: 'fixture-owner', chainId: '84532',
      action: 'PURCHASE', actionDigest: evidence, paymentAsset: 'USDC_TEST', paymentKind: 'STABLECOIN',
      paymentMethod: 'PREPAID', rate: {unitsNumerator: '3', weiDenominator: '7', evidenceDigest: evidence},
      estimatedAt: new Date(time - 1000).toISOString(), expiresAt: new Date(time + 120000).toISOString(),
      operations: [{operationId: 'call', callDigest: evidence, executionGasLimit: '100', maxFeePerGasWei: '2',
        l1DataFeeCapWei: '30', otherNetworkFeeCapWei: '10'}]}, new Date(time).toISOString());
    const closed = quote('closed'), held = quote('held'), a = gasAccounts(closed);
    for (const account of [
      {id: a.prepaid, asset: closed.paymentAsset, normalSide: 'credit' as const},
      {id: 'fixture_cash', asset: closed.paymentAsset, normalSide: 'debit' as const},
      {id: a.ethAvailable, asset: 'native:84532:ETH', normalSide: 'debit' as const},
      {id: 'fixture_capital', asset: 'native:84532:ETH', normalSide: 'credit' as const},
    ]) await ledger.createAccount({...account, allowNegative: false});
    await ledger.post({idempotencyKey: 'fixture-fund', externalRef: 'fixture-fund', description: 'Synthetic recovery drill', postings: [
      {accountId: a.prepaid, side: 'credit', units: '1000'}, {accountId: 'fixture_cash', side: 'debit', units: '1000'},
      {accountId: a.ethAvailable, side: 'debit', units: '1000'}, {accountId: 'fixture_capital', side: 'credit', units: '1000'},
    ]});
    for (const q of [closed, held]) {
      await gas.reserve(q, {ownerRef: q.ownerRef, quoteDigest: q.digest, actionDigest: q.actionDigest,
        maximumPaymentUnits: q.maximumPaymentUnits, authorizationDigest: evidence});
      await gas.prepare(q.transactionId, 'call', 'eip155:84532:userop:' + q.transactionId, evidence);
    }
    const cost = {operationId: 'call', executionRef: 'eip155:84532:userop:closed', evidenceDigest: evidence,
      outcome: 'SUCCESS' as const, executionWei: '100', l1DataWei: '20', otherNetworkWei: '5'};
    assert.equal(await gas.recordCost(closed.transactionId, cost), 'RECORDED');
    const closedReceipt = await gas.settle(closed.transactionId, evidence);
    const verified = await ledger.verify();
    assert.deepEqual(verified.issues, []);
    assert.equal(verified.head.sequence, '5');
    // Retain the trusted checkpoint independently of the archived database bytes.
    const expected = await snapshot(source);
    const digest = gasDigest(expected);
    const pending = gasAccounts(held);
    for (const [id, units] of [[a.prepaid, '844'], [pending.held, '103'], [a.held, '0'],
      [a.ethAvailable, '635'], [pending.ethHeld, '240'], [a.ethHeld, '0']]) {
      assert.equal(expected.balances.find(row => row.id === id)?.units, units);
    }
    assert.deepEqual(expected.reservations.map(r => [r.transaction_id, Boolean(r.cost), Boolean(r.closure)]),
      [['closed', true, true], ['held', false, false]]);
    const options = {maxBuffer: 16 * 1024 * 1024, timeout: 30000};
    const archive = execFileSync('docker', ['exec', name, 'pg_dump', '-U', 'postgres', '-Fc', '-d', from], options);
    execFileSync('docker', ['exec', '-i', name, 'pg_restore', '-U', 'postgres', '--exit-on-error',
      '--single-transaction', '-d', to], {...options, input: archive});
    const restoredLedger = new ControlLedger(restored), restoredGas = new GasControls(restored);
    assert.deepEqual(await restoredLedger.verify(verified.head), verified);
    assert.equal((await restoredLedger.verify({...verified.head, eventHash: 'f'.repeat(64)})).ok, false);
    assert.equal(gasDigest(await snapshot(restored)), digest);
    assert.equal(await restoredGas.recordCost(closed.transactionId, cost), 'RECORDED');
    assert.deepEqual(await restoredGas.settle(closed.transactionId, evidence), closedReceipt);
    await assert.rejects(restoredGas.recordCost(closed.transactionId, {...cost, executionWei: '101'}), /Conflicting gas execution receipt/);
    await assert.rejects(restoredGas.settle(closed.transactionId, 'b'.repeat(64)), /Gas closure conflict/);
    assert.deepEqual(await restoredLedger.verify(verified.head), verified);
    assert.equal(gasDigest(await snapshot(restored)), digest);

    const heldCost = {...cost, executionRef: 'eip155:84532:userop:held'};
    const noReceipt = await restoredGas.settle(held.transactionId, evidence);
    assert.equal(noReceipt.status, 'REVIEW_REQUIRED');
    assert.equal(noReceipt.chargeUnits, null);
    await assert.rejects(restoredGas.recordCost(held.transactionId, cost), /does not match prepared execution/);
    assert.deepEqual(await snapshot(restored), expected);

    const secondPool = new Pool({
      connectionString: restored.options.connectionString, application_name: to + '_secondary',
    });
    opened.push(secondPool);
    const secondWorker = new GasControls(secondPool);
    assert.deepEqual(await raceOnRestoredReservation(restored, held.transactionId, [
      () => restoredGas.recordCost(held.transactionId, heldCost),
      () => secondWorker.recordCost(held.transactionId, heldCost),
    ]), ['RECORDED', 'RECORDED']);
    const booked = await snapshot(restored);
    await assert.rejects(secondWorker.recordCost(held.transactionId, {...heldCost, executionWei: '101'}),
      /Conflicting gas execution receipt/);
    assert.deepEqual(await snapshot(restored), booked);
    const closures = await raceOnRestoredReservation(restored, held.transactionId, [
      () => restoredGas.settle(held.transactionId, evidence),
      () => secondWorker.settle(held.transactionId, evidence),
    ]);
    assert.deepEqual(closures[0], closures[1]);
    assert.equal(closures[0].status, 'SETTLED');
    assert.equal(closures[0].chargeUnits, '53');
    assert.equal(closures[0].refundUnits, '50');

    const resumed = await snapshot(restored);
    assert.deepEqual(resumed.reservations[0], expected.reservations[0]);
    assert.deepEqual(resumed.reservations.map(row => [
      row.transaction_id, row.cost?.expense_sequence, row.closure?.journal_sequence,
    ]), [['closed', 4, 5], ['held', 6, 7]]);
    for (const [id, units] of [[a.prepaid, '894'], [a.held, '0'], [a.ethAvailable, '750'],
      [a.ethHeld, '0'], [a.expense, '250'], [a.reimbursement, '106']]) {
      assert.equal(resumed.balances.find(row => row.id === id)?.units, units);
    }
    const result = await restoredLedger.verify(verified.head);
    assert.equal(result.ok, true);
    assert.equal(result.head.sequence, '7');
    assert.deepEqual(await restoredGas.settle(held.transactionId, evidence), closures[0]);
    assert.deepEqual(await snapshot(restored), resumed);
    assert.equal(gasDigest(await snapshot(source)), digest);
  } finally {
    try {
      await Promise.all(opened.map(pool => pool.end()));
      for (const db of databases.reverse()) {
        for (let attempt=0;;attempt++) {
          try { await root.query('DROP DATABASE ' + db); break; }
          catch (error) {
            if ((error as {code?: string}).code !== '55006' || attempt === 9) throw error;
            await setTimeout(100);
          }
        }
      }
      await root.query('DROP ROLE IF EXISTS ' + role);
    } finally { await root.end(); }
  }
});
