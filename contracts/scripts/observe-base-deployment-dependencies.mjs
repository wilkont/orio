import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Interface, keccak256 } from 'ethers';
import { readPublicBaseCheckpoint } from './observe-base-public-candidate-feeds.mjs';
import { boundedFile } from './prepare-base-wallet-factory.mjs';
import { chainAddress, chainHash, chainObject, chainQuantity } from '../../services/control-foundation/src/chain-evidence.ts';
import { baseNativeUsdc, circleImplementationSlot, HttpsBaseReserveCustodyReader } from '../../services/control-foundation/src/chain-rpc.ts';

const sharedAddresses = Object.freeze({
  'entry-point': '0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
  master: baseNativeUsdc,
  sequencer: '0xbcf85224fc0756b9fa45aa7892530b47e10b6433',
});
const streamsVerifier = '0xde1a28d87afd0f546505b28ab50410a5c3a7387a';
const providers = [
  { sourceId: 'base-official', endpoint: 'https://mainnet.base.org' },
  { sourceId: 'publicnode', endpoint: 'https://base-rpc.publicnode.com' },
];
const abi = new Interface([
  'function decimals() view returns (uint8)', 'function paused() view returns (bool)',
  'function typeAndVersion() view returns (string)',
  'function wat() view returns (bytes32)',
  'function s_accessController() view returns (address)', 'function s_feeManager() view returns (address)',
]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const zeroAddress = '0x' + '0'.repeat(40);
const nonzeroHash = value => typeof value === 'string' && /^0x[0-9a-f]{64}(?![\s\S])/.test(value) && BigInt(value) > 0n;

function reviewedChronicle(source) {
  const candidate = chainObject(source);
  assert(Object.keys(candidate).length === 4 && typeof candidate.source === 'string' &&
    /^0x[0-9a-f]{40}(?![\s\S])/.test(candidate.source) && candidate.source !== zeroAddress &&
    ![...Object.values(sharedAddresses), streamsVerifier].includes(candidate.source) &&
    nonzeroHash(candidate.feedId) && nonzeroHash(candidate.sourceCodeHash) &&
    typeof candidate.precision === 'string' && /^(0|[1-9]|1[0-8])(?![\s\S])/.test(candidate.precision), 'Invalid reviewed Chronicle source');
  return candidate;
}

/** Observe the external runtime manifest shape needed for the opening-state preflight. */
export async function observeBaseDeploymentDependencies(first, second, now = Math.floor(Date.now() / 1000), chronicle) {
  const candidate = chronicle === undefined ? undefined : reviewedChronicle(chronicle);
  const addresses = { ...sharedAddresses,
    ...(candidate ? { 'chronicle-source': candidate.source } : { 'pyth-source': '0x8250f4af4b972684f7b336503e2d6dfedeb1487a' }),
    'streams-verifier': streamsVerifier };
  const { block, checkpointAge } = await readPublicBaseCheckpoint(first, second, now);
  const tag = '0x' + block.number.toString(16);
  const pin = { blockHash: block.hash, requireCanonical: true };
  const sources = [first, second];
  const observations = await Promise.all(sources.map(async source => {
    const call = async (to, method) => {
      const raw = await source.request('eth_call', [{ to, data: abi.encodeFunctionData(method) }, pin]);
      assert(typeof raw === 'string' && /^0x(?:[a-f0-9]{64})+(?![\s\S])/.test(raw), 'Malformed dependency ABI response');
      const decoded = abi.decodeFunctionResult(method, raw);
      assert.equal(abi.encodeFunctionResult(method, decoded), raw, 'Noncanonical dependency ABI response');
      return decoded[0];
    };
    const pointer = await source.request('eth_getStorageAt', [baseNativeUsdc, circleImplementationSlot, pin]);
    assert(typeof pointer === 'string' && /^0x0{24}[a-f0-9]{40}(?![\s\S])/.test(pointer), 'Malformed USDC implementation slot');
    const implementation = chainAddress('0x' + pointer.slice(-40));
    assert(implementation !== zeroAddress && !Object.values(addresses).includes(implementation), 'Invalid USDC implementation');
    const dependencies = { ...addresses, 'master-implementation': implementation };
    const runtimes = [];
    for (const [role, address] of Object.entries(dependencies)) {
      const code = await source.request('eth_getCode', [address, pin]);
      assert(typeof code === 'string' && code.length <= 49_154 && /^0x(?:[a-f0-9]{2})+(?![\s\S])/.test(code), `Missing or malformed ${role} runtime`);
      runtimes.push({ role, address, runtimeSha256: sha(Buffer.from(code.slice(2), 'hex')), runtimeKeccak256: keccak256(code) });
    }
    const decimals = await call(baseNativeUsdc, 'decimals');
    const paused = await call(baseNativeUsdc, 'paused');
    const verifier = addresses['streams-verifier'];
    const version = await call(verifier, 'typeAndVersion');
    const accessController = chainAddress((await call(verifier, 's_accessController')).toLowerCase());
    const feeManager = chainAddress((await call(verifier, 's_feeManager')).toLowerCase());
    assert(decimals === 6n && paused === false, 'Native USDC precision or issuer pause differs from opening expectations');
    assert(typeof version === 'string' && /^VerifierProxy [0-9.]+(?![\s\S])/.test(version), 'Unexpected Streams verifier type');
    if (candidate) {
      const observedIdentity = await call(candidate.source, 'wat');
      const observedPrecision = await call(candidate.source, 'decimals');
      assert(runtimes.find(row => row.role === 'chronicle-source').runtimeKeccak256 === candidate.sourceCodeHash &&
        observedIdentity === candidate.feedId && observedPrecision === BigInt(candidate.precision),
      'Chronicle source identity, code or precision differs from review');
    }
    const after = chainObject(await source.request('eth_getBlockByNumber', [tag, false]));
    assert(chainQuantity(after.number) === block.number && chainHash(after.hash) === block.hash &&
      chainQuantity(after.timestamp) === block.timestamp, 'Finalized dependency checkpoint changed during read');
    return { runtimes, nativeUsdc: { decimals: Number(decimals), paused }, streams: { version, accessController, feeManager },
      ...(candidate ? { chronicle: { source: candidate.source, feedId: candidate.feedId, precision: candidate.precision } } : {}) };
  }));
  assert.deepEqual(observations[0], observations[1], 'External deployment dependencies differ between providers');
  const observation = observations[0];
  const manifest = { schemaVersion: 1, chainId: '8453',
    contracts: observation.runtimes.map(({ role, address, runtimeSha256 }) => ({ role, address, runtimeSha256 })) };
  const manifestBytes = JSON.stringify(manifest, null, 2) + '\n';
  return { manifestBytes, evidence: {
    status: 'PUBLIC_BASE_DEPENDENCIES_OBSERVED', chainId: '8453', sources: sources.map(source => source.sourceId),
    observedAt: new Date(now * 1000).toISOString(),
    checkpoint: { blockNumber: String(block.number), blockHash: block.hash, timestamp: String(block.timestamp), ageSeconds: Number(checkpointAge) },
    candidateExternalManifestSha256: sha(manifestBytes), ...observation,
    providerAdmissionVerified: false, deploymentAuthorizationVerified: false, financialExecutionEnabled: false,
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [manifestPath, evidencePath, selector, sourcePath, expectedDigest] = process.argv.slice(2);
    assert((process.argv.length === 4 || process.argv.length === 7 && selector === '--chronicle') &&
      manifestPath?.endsWith('.json') && evidencePath?.endsWith('.json') &&
      manifestPath !== evidencePath, 'Supply two new JSON paths for the candidate manifest and observation');
    let candidate;
    if (selector === '--chronicle') {
      const bytes = await boundedFile(sourcePath, 8192);
      assert(sha(bytes) === expectedDigest, 'Chronicle source input differs from its independently supplied SHA-256');
      candidate = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      reviewedChronicle(candidate);
    }
    const { manifestBytes, evidence } = await observeBaseDeploymentDependencies(
      ...providers.map(config => new HttpsBaseReserveCustodyReader(config)), undefined, candidate);
    await writeFile(manifestPath, manifestBytes, { flag: 'wx', mode: 0o600 });
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: evidence.status, checkpoint: evidence.checkpoint, candidateExternalManifestSha256: evidence.candidateExternalManifestSha256 }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Public Base dependency observation failed');
    process.exitCode = 1;
  }
}
