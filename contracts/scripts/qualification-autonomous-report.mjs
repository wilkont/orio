import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import solc from 'solc';
import { compileAutonomousContracts } from './compile-autonomous.mjs';

// Qualification inventory only. It does not read credentials, contact a chain,
// deploy contracts, or grant production execution.
const root = new URL('../../', import.meta.url);
const control = 'services/control-foundation/';
const [output] = process.argv.slice(2);
if (process.argv.length !== 3 || !output.endsWith('.json')) {
  throw new Error('Supply an explicit new qualification report JSON path');
}

const inputs = [
  'contracts/package.json', 'contracts/package-lock.json', 'contracts/scripts/compile-autonomous.mjs',
  'contracts/scripts/qualification-autonomous-report.mjs', 'contracts/scripts/build-base-gas.mjs', 'contracts/src', 'contracts/sdk',
  'contracts/scripts/prepare-base-inactive-deployment.mjs', 'contracts/scripts/prepare-base-wallet-factory.mjs', 'contracts/scripts/compile.mjs',
  'contracts/scripts/verify-base-deployment-preflight.mjs',
  'contracts/scripts/observe-base-deployment-dependencies.mjs',
  'contracts/scripts/prepare-base-chronicle-price-delivery.mjs',
  'contracts/scripts/observe-base-deployment-dependencies.mjs',
  'contracts/scripts/prepare-base-deployment-authorization.mjs',
  'contracts/scripts/verify-base-deployment-fees.mjs',
  'contracts/scripts/verify-base-governance-transaction.mjs',
  'contracts/scripts/verify-base-reserve-oracle.mjs',
  'contracts/scripts/prepare-base-chronicle-price-delivery.mjs',
  'contracts/scripts/observe-base-wallet-recovery.mjs',
  'contracts/scripts/observe-base-wallet-receipt.mjs',
  'contracts/scripts/bind-hosted-base-wallet-admission.mjs',
  'contracts/scripts/observe-hosted-base-wallet-dispatch.mjs',
  'contracts/scripts/verify-local-base-alto.mjs',
  control + 'src', control + 'migrations', control + 'pending-migrations',
  control + 'package.json', control + 'package-lock.json', control + 'tsconfig.json',
  control + 'config/approved-monetary-policy.json', control + 'config/approved-reserve-risk-policy.json',
  control + 'config/initial-master.json', control + 'scripts/bootstrap-autonomous-qualification.ts',
  control + 'scripts/build-valuation-journal-lambda.mjs',
  control + 'scripts/replay-autonomous-qualification.ts',
  control + 'scripts/verify-sepolia-replay-archive.ts',
  control + 'scripts/verify-runtime-contracts.ts',
  control + 'scripts/prepare-base-activation.ts',
  control + 'scripts/check-signed-price-delivery.ts',
  control + 'scripts/prepare-base-signed-price-delivery.ts',
  control + 'scripts/observe-base-settlement.ts',
  control + 'scripts/observe-base-network-fees.ts',
  control + 'scripts/preview-base-gas-reconciliation.ts',
  control + 'scripts/prepare-hosted-base-gas-closure.ts',
  control + 'scripts/prepare-hosted-base-treasury-credit.ts',
  control + 'scripts/prepare-base-gas-treasury.ts',
  control + 'scripts/verify-hosted-base-gas-closure.ts',
  control + 'scripts/collect-base-ledger-aws-readback.ts',
  control + 'scripts/verify-base-ledger-admission.ts',
  control + 'scripts/verify-base-ledger-role-inventory.ts',
  control + 'scripts/prepare-base-ledger-schema.ts',
  control + 'scripts/prepare-base-ledger-access.ts',
  control + 'scripts/audit-base-ledger-restore.ts',
  control + 'scripts/verify-base-ledger-hybrid-tls.mjs',
  control + 'Dockerfile.base-rpc-gateway',
  'infrastructure/aws/autonomous-import-qualification-artifacts.json',
  'infrastructure/aws/autonomous-import-qualification-foundation.json',
  'infrastructure/aws/autonomous-import-qualification-worker.json',
  'infrastructure/aws/base-gas-close-qualification-worker.json',
  'infrastructure/aws/base-gas-close-hosted-worker.json',
  'infrastructure/aws/base-treasury-opening-access.json',
  'infrastructure/aws/base-wallet-admission-artifacts.yaml',
  'infrastructure/aws/base-wallet-admission-access.yaml',
  'infrastructure/aws/base-ledger-artifacts.yaml',
  'infrastructure/aws/publish_base_release_artifacts.py',
  'infrastructure/aws/publish_base_wallet_gas_paused_artifacts.py',
  'infrastructure/aws/prepare_base_wallet_gas_paused_deployment.py',
  'infrastructure/aws/verify_base_wallet_gas_paused_deployment.py',
  'infrastructure/aws/verify-base-ledger-artifact-transfer.py',
  'infrastructure/aws/base-ledger-production-foundation.yaml',
  'infrastructure/aws/base-ledger-production-stack-policy.json',
  'infrastructure/aws/base-ledger-post-quantum-parameters.yaml',
  'infrastructure/aws/base-ledger-hybrid-iam-canary.yaml',
  'infrastructure/aws/base-ledger-recovery-api.yaml',
  'infrastructure/aws/base-ledger-install-worker.json',
  'infrastructure/aws/base-ledger-writer.json',
  'infrastructure/aws/base-ledger-catch-up-schedule.yaml',
  'infrastructure/aws/verify-base-ledger-schedule.py',
  'infrastructure/aws/verify-base-ledger-schedule.py',
  'infrastructure/aws/base-ledger-operations-topic.yaml',
  'infrastructure/aws/base-rpc-gateway-certificates.yaml',
  'infrastructure/aws/prepare-base-rpc-certificate-validation.py',
  'infrastructure/aws/base-rpc-gateway-registry.yaml',
  'infrastructure/aws/verify-base-rpc-ecr-image.py',
  'infrastructure/aws/base-rpc-gateway.yaml',
  'infrastructure/aws/verify-base-rpc-gateway-inputs.py',
  'infrastructure/aws/base-rpc-egress.yaml',
  'infrastructure/aws/base-release-owner-key.yaml',
  'infrastructure/aws/verify-base-ledger-foundation.py',
  'infrastructure/aws/verify-base-ledger-rpc-services.py',
];
const tracked = execFileSync('git', ['ls-files', '-z', '--', ...inputs], { cwd: fileURLToPath(root), encoding: 'utf8' });
const paths = Array.from(new Set(tracked.split('\0').filter(Boolean))).sort();
if (!inputs.every(input => paths.some(path => path === input || path.startsWith(input + '/')))) {
  throw new Error('Qualification inventory is missing tracked source inputs');
}
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sourceDigests = await Promise.all(paths.map(async path => ({ path,
  sha256: sha256((await readFile(new URL(path, root), 'utf8')).replace(/\r\n/g, '\n')),
})));

const compiled = compileAutonomousContracts();
const artifacts = Object.keys(compiled).filter(path => path.startsWith('src/')).sort().flatMap(path =>
  Object.entries(compiled[path]).filter(([, artifact]) => artifact.evm.bytecode.object.length).map(([name, artifact]) => ({
    path: 'contracts/' + path, name,
    creationSha256: sha256(Buffer.from(artifact.evm.bytecode.object, 'hex')),
    runtimeTemplateSha256: sha256(Buffer.from(artifact.evm.deployedBytecode.object, 'hex')),
  })));
const report = {
  schemaVersion: 1,
  purpose: 'Autonomous settlement qualification and inactive Base controller source and bytecode inventory',
  compiler: solc.version(),
  candidateNetworks: ['84532', '31337'],
  inactiveMainnetArtifact: { chainId: '8453', contract: 'ORIOBaseLaunchController',
    launchTimelock: 'ORIOBaseLaunchTimelock', issuanceInitiallyEnabled: false },
  productionQualified: false,
  financialExecutionEnabled: false,
  releaseDigest: sha256(JSON.stringify(sourceDigests)),
  contractSetDigest: sha256(JSON.stringify(artifacts)),
  sourceDigests,
  artifacts,
};
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(`Wrote qualification inventory for ${artifacts.length} contracts`);
