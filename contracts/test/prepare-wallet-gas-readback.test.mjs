import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { walletGasArchiveReadbackCanary } from '../sdk/base-wallet-gas-readback.mjs';

const script = fileURLToPath(new URL('../scripts/prepare-wallet-gas-readback.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('readback preparation binds its configuration to the exact diagnostic canary and private gateways', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orio-readback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canaryPath = join(directory, 'canary.json');
  const configurationPath = join(directory, 'release.json');
  const host = 'orio-base-ledger-prod.fixture.us-east-1.rds.amazonaws.com';
  const key = 'arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111';
  const canary = run('canary', canaryPath);
  const expected = walletGasArchiveReadbackCanary();
  assert.equal(canary.status, 0, canary.stderr);
  assert.deepEqual(await readFile(canaryPath), expected.bytes);
  const canaryReport = JSON.parse(canary.stdout);
  assert.equal(canaryReport.objectKey, 'proof/' + expected.reference.sha256 + '.json');
  assert.equal(canaryReport.checksumSha256Base64, createHash('sha256').update(expected.bytes).digest('base64'));
  assert.equal(run('canary', canaryPath).status, 1);
  assert.equal(run('publish-canary', configurationPath, key).status, 1);
  assert.equal(run('publish-canary', configurationPath, 'alias/unreviewed', '--apply').status, 1);
  assert.match(run('publish-canary', canaryPath, key, '--apply').stderr, /Output already exists/);

  for (const args of [
    [host, key, 'null', 'primary', 'secondary'],
    [host, key, 'canary-version', 'primary', 'primary'],
    ['database.example', key, 'canary-version', 'primary', 'secondary'],
  ]) {
    assert.equal(run('configuration', configurationPath, ...args).status, 1);
  }
  const configuration = run('configuration', configurationPath, host, key, 'canary-version', 'primary', 'secondary');
  assert.equal(configuration.status, 0, configuration.stderr);
  const file = await readFile(configurationPath);
  const report = JSON.parse(configuration.stdout);
  assert.deepEqual(JSON.parse(file), {
    databaseHost: host,
    archiveScope: {
      bucket: canaryReport.bucket, encryptionKeyArn: key, firstProvider: 'primary', secondProvider: 'secondary',
    },
    canary: { ...expected.reference, versionId: 'canary-version' },
  });
  assert.deepEqual(report.environment, {
    ORIO_WALLET_GAS_MODE: 'READBACK',
    ORIO_WALLET_GAS_CONFIGURATION_SHA256: createHash('sha256').update(file).digest('hex'),
    ORIO_WALLET_GAS_RPC_FIRST: 'https://base-rpc-primary.orio.io/',
    ORIO_WALLET_GAS_RPC_SECOND: 'https://base-rpc-secondary.orio.io/',
  });
  assert.equal(report.awsCalls, 0);
});
