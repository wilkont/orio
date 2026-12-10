import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Interface, keccak256 } from 'ethers';
import { observeBaseDeploymentDependencies } from '../scripts/observe-base-deployment-dependencies.mjs';
import { circleImplementationSlot } from '../../services/control-foundation/src/chain-rpc.ts';

const abi = new Interface([
  'function decimals() view returns (uint8)', 'function paused() view returns (bool)',
  'function typeAndVersion() view returns (string)',
  'function s_accessController() view returns (address)', 'function s_feeManager() view returns (address)',
  'function wat() view returns (bytes32)',
]);
const now = 100_000;
const hash = '0x' + 'a'.repeat(64);
const implementation = '0x' + 'eb'.repeat(20);
const zeroAddress = '0x' + '0'.repeat(40);
const block = { hash, number: '0x64', timestamp: '0x' + (now - 60).toString(16) };
const chronicle = { source: '0x' + '5'.repeat(40), feedId: '0x' + 'e'.repeat(64), sourceCodeHash: keccak256('0x6000'), precision: '18' };

function reader(sourceId, options = {}) {
  let anchors = 0;
  return { sourceId, async request(method, params) {
    if (method === 'eth_chainId') return '0x2105';
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'finalized') return block;
      assert.deepEqual(params, [block.number, false]);
      if (++anchors === 2 && options.changeAnchor) return { ...block, hash: '0x' + 'b'.repeat(64) };
      return block;
    }
    const pin = { blockHash: hash, requireCanonical: true };
    assert.deepEqual(params.at(-1), pin);
    if (method === 'eth_getStorageAt') {
      assert.equal(params[1], circleImplementationSlot);
      return '0x' + '0'.repeat(24) + (options.implementation ?? implementation).slice(2);
    }
    if (method === 'eth_getCode') return options.bytecode ?? '0x6000';
    assert.equal(method, 'eth_call');
    const { data, to } = params[0];
    const fn = abi.getFunction(data);
    const value = {
      decimals: to === chronicle.source ? options.chroniclePrecision ?? 18 : 6,
      wat: options.chronicleFeedId ?? chronicle.feedId, paused: options.paused ?? false, typeAndVersion: 'VerifierProxy 2.0.0',
      s_accessController: zeroAddress, s_feeManager: options.feeManager ?? zeroAddress,
    }[fn.name];
    return abi.encodeFunctionResult(fn, [value]);
  } };
}

test('observes exactly the six deployment dependencies and pins the observed bytes without admission', async () => {
  const { manifestBytes, evidence } = await observeBaseDeploymentDependencies(reader('first'), reader('second'), now);
  const manifest = JSON.parse(manifestBytes);
  assert.deepEqual(manifest.contracts.map(item => item.role), ['entry-point', 'master', 'sequencer', 'pyth-source', 'streams-verifier', 'master-implementation']);
  assert.equal(manifest.contracts.at(-1).address, implementation);
  assert.equal(evidence.candidateExternalManifestSha256, createHash('sha256').update(manifestBytes).digest('hex'));
  assert.equal(evidence.checkpoint.blockHash, hash);
  assert.equal(evidence.providerAdmissionVerified, false);
  assert.equal(evidence.financialExecutionEnabled, false);
});

test('observes a pinned Chronicle source in the external manifest and fails closed on identity changes', async () => {
  const run = (source, options) => observeBaseDeploymentDependencies(reader('first'), reader('second', options), now, source);
  const { manifestBytes, evidence } = await run(chronicle);
  assert.deepEqual(JSON.parse(manifestBytes).contracts.map(item => item.role),
    ['entry-point', 'master', 'sequencer', 'chronicle-source', 'streams-verifier', 'master-implementation']);
  assert.deepEqual(evidence.chronicle, { source: chronicle.source, feedId: chronicle.feedId, precision: chronicle.precision });
  assert.equal(evidence.providerAdmissionVerified, false);
  await assert.rejects(run({ ...chronicle, sourceCodeHash: hash }), /Chronicle source identity/);
  await assert.rejects(run(chronicle, { chroniclePrecision: 8 }), /Chronicle source identity/);
  await assert.rejects(run(chronicle, { chronicleFeedId: hash }), /Chronicle source identity/);
  await assert.rejects(run({ ...chronicle, source: zeroAddress }), /Invalid reviewed Chronicle source/);
});

test('rejects disagreement, an issuer pause, invalid pointers and changed checkpoints', async () => {
  const run = options => observeBaseDeploymentDependencies(reader('first'), reader('second', options), now);
  await assert.rejects(run({ bytecode: '0x6001' }), /dependencies differ/);
  await assert.rejects(run({ feeManager: implementation }), /dependencies differ/);
  await assert.rejects(run({ implementation: zeroAddress }), /Invalid USDC implementation/);
  await assert.rejects(run({ paused: true }), /issuer pause/);
  await assert.rejects(run({ changeAnchor: true }), /checkpoint changed/);
});
