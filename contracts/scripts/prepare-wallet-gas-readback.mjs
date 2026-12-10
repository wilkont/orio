import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { walletGasArchiveReadbackCanary } from '../sdk/base-wallet-gas-readback.mjs';

const archiveBucket = 'orio-base-wallet-admission-720232346199-useast1';
const keyPattern = /^arn:aws:kms:us-east-1:720232346199:key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
const versionPattern = /^[A-Za-z0-9._~+/=-]{1,1024}(?![\s\S])/;
const hostPattern = /^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/;
const providerPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}(?![\s\S])/;
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');

const [mode, output, ...inputs] = process.argv.slice(2);
try {
  if (!output?.endsWith('.json')) throw Error('Supply a new JSON output path');
  const { bytes, reference } = walletGasArchiveReadbackCanary();
  const archive = {
    bucket: archiveBucket,
    objectKey: 'proof/' + reference.sha256 + '.json',
    checksumSha256Base64: Buffer.from(reference.sha256, 'hex').toString('base64'),
  };
  if (mode === 'canary' && inputs.length === 0) {
    await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ...archive, ...reference, awsCalls: 0 }));
  } else if (mode === 'configuration' && inputs.length === 5) {
    const [databaseHost, encryptionKeyArn, versionId, firstProvider, secondProvider] = inputs;
    if (!hostPattern.test(databaseHost) || !keyPattern.test(encryptionKeyArn) ||
        !versionPattern.test(versionId) || versionId === 'null' ||
        ![firstProvider, secondProvider].every(provider => providerPattern.test(provider)) ||
        firstProvider === secondProvider) throw Error('Invalid wallet gas readback scope');
    const configuration = Buffer.from(JSON.stringify({
      databaseHost,
      archiveScope: { bucket: archiveBucket, encryptionKeyArn, firstProvider, secondProvider },
      canary: { ...reference, versionId },
    }) + '\n');
    await writeFile(output, configuration, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({
      ...archive,
      versionId,
      environment: {
        ORIO_WALLET_GAS_MODE: 'READBACK',
        ORIO_WALLET_GAS_CONFIGURATION_SHA256: checksum(configuration),
        ORIO_WALLET_GAS_RPC_FIRST: 'https://base-rpc-primary.orio.io/',
        ORIO_WALLET_GAS_RPC_SECOND: 'https://base-rpc-secondary.orio.io/',
      },
      awsCalls: 0,
    }));
  } else {
    throw Error('Use canary <output.json> or configuration <output.json> <database-host> <archive-key-arn> <verified-s3-version> <primary-provider-id> <secondary-provider-id>');
  }
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'Output already exists' : error.message);
  process.exitCode = 1;
}
