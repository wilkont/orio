import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, ZeroHash, concat, id, keccak256, toBeHex, toQuantity } from 'ethers';
import { compileContracts } from './compile.mjs';
import { attachGasConsents } from '../sdk/gas-permit.mjs';
import { baseAccountAuthorizationHash } from '../sdk/base-wallet-signed-operation.mjs';

const [report] = process.argv.slice(2);
assert(process.argv.length === 3 && report?.endsWith('.json'), 'Supply a new local JSON report path');
const anvilImage = 'ghcr.io/foundry-rs/foundry@sha256:8347b728d5d393dac1c018691b36f506d23b9dcd78341d40ea0fcb11c3a19cdd';
const altoImage = 'ghcr.io/pimlicolabs/alto@sha256:4c53ad1eb0dca773d1f7ec5bff6de4bf251c679aa1d97ae73ce43d14f53f06ad';
const point = '0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const network = `orio-alto-${randomUUID()}`;
const containers = [];
const loopbackRelays = [];
const docker = args => {
  try {
    return execFileSync('docker', args, { timeout: 20_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw Error(`Docker ${args[0]} failed during isolated qualification`);
  }
};
function runContainer(args) {
  const container = docker(['run', '-d', '--rm', '--network', network, '--cap-drop', 'ALL', ...args]);
  assert.match(container, /^[a-f0-9]{64}$/);
  containers.push(container);
  return container;
}
async function localRelay(bridge, target) {
  // Docker Desktop does not publish ports on an internal network. The host side
  // only binds loopback and Docker exec forwards to a fixed private destination.
  const forward = 'import {readFileSync} from "node:fs"; const r=await fetch(process.argv[1],{method:"POST",' +
    'headers:{"Content-Type":"application/json"},body:readFileSync(0),signal:AbortSignal.timeout(4000)});process.stdout.write(await r.text());';
  const server = createServer(async (req, res) => {
    try {
      assert(req.method === 'POST' && req.url === '/');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = Buffer.concat(chunks);
      assert(payload.length <= 128 * 1024);
      const result = execFileSync('docker', ['exec', '-i', bridge, 'node', '--input-type=module', '-e', forward, target],
        { input: payload, timeout: 7000, stdio: ['pipe', 'pipe', 'pipe'] });
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(result);
    } catch {
      res.writeHead(502, { Connection: 'close' });
      res.end();
    }
  }).listen(0, '127.0.0.1');
  loopbackRelays.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}/`;
}
async function rpc(url, method, params = []) {
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const envelope = await response.json();
  assert(response.ok && envelope.id === 1 && envelope.jsonrpc === '2.0');
  return envelope;
}
async function awaitChain(url) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const response = await rpc(url, 'eth_chainId').catch(() => null);
    if (response?.result === '0x2105') return;
    await delay(400);
  }
  throw Error('Isolated RPC did not start on the fixture chain');
}

let evidence;
let provider;
let phase = 'starting the fixture node';
docker(['network', 'create', '--internal', network]);
try {
  runContainer(['--network-alias', 'fixture-chain', '--entrypoint', 'anvil', anvilImage,
    '--host', '0.0.0.0', '--chain-id', '8453', '--hardfork', 'cancun', '--silent']);
  const bridge = runContainer(['node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54',
    'node', '-e', 'setInterval(()=>{},60000)']);
  const chainUrl = await localRelay(bridge, 'http://fixture-chain:8545');
  await awaitChain(chainUrl);
  phase = 'deploying the fixture contracts';
  provider = new JsonRpcProvider(chainUrl, 8453, { cacheTimeout: -1, batchMaxCount: 1 });
  const signer = await provider.getSigner(0);
  const owner = Wallet.createRandom(), treasury = Wallet.createRandom();
  const artifacts = compileContracts(true, undefined, true);
  const deploy = async (file, name, ...args) => {
    const artifact = artifacts[file][name];
    const contract = await new ContractFactory(artifact.abi, '0x' + artifact.evm.bytecode.object, signer).deploy(...args);
    await contract.waitForDeployment();
    return contract;
  };
  const settle = async transaction => assert.equal((await (await transaction).wait()).status, 1);
  const compiledEntry = await deploy('@account-abstraction/contracts/core/EntryPoint.sol', 'EntryPoint');
  const entryCode = await provider.getCode(await compiledEntry.getAddress());
  assert.equal(await provider.getCode(point), '0x');
  await provider.send('anvil_setCode', [point, entryCode]);
  const entry = new Contract(point, compiledEntry.interface, signer);
  const governance = await deploy('src/ORIOGovernanceTimelock.sol', 'ORIOGovernanceTimelock', 5, [signer.address], [signer.address]);
  const gasSource = 'src/ORIOBaseGasContracts.sol';
  const paymaster = await deploy(gasSource, 'ORIOBaseTreasuryPaymaster', keccak256(entryCode), await governance.getAddress());
  const paymasterAddress = await paymaster.getAddress();
  const target = await deploy('test/GasExecutionTarget.sol', 'GasExecutionTarget');
  const account = await deploy(gasSource, 'ORIOBaseRecoverableGasAccount', keccak256(entryCode), paymasterAddress,
    keccak256(await provider.getCode(paymasterAddress)), owner.address,
    [Wallet.createRandom().address, Wallet.createRandom().address], 2, 2 * 24 * 60 * 60);
  const configure = paymaster.interface.encodeFunctionData('configure', [treasury.address, true, 0]);
  const stake = paymaster.interface.encodeFunctionData('addStake', [5]);
  const governed = async (data, value, salt) => {
    await settle(governance.schedule(paymasterAddress, value, data, ZeroHash, salt, 5));
    await provider.send('evm_increaseTime', [6]);
    await settle(governance.execute(paymasterAddress, value, data, ZeroHash, salt, { value }));
  };
  await governed(configure, 0n, id('orio local configure'));
  await governed(stake, 10n ** 18n, id('orio local stake'));
  await settle(paymaster.deposit({ value: 10n ** 18n }));
  phase = 'starting the isolated bundler';
  const executor = Wallet.createRandom(), utility = Wallet.createRandom();
  for (const address of [executor.address, utility.address])
    await provider.send('anvil_setBalance', [address, toQuantity(10n ** 21n)]);
  runContainer(['--network-alias', 'fixture-alto', altoImage, '--entrypoints', point, '--rpc-url', 'http://fixture-chain:8545',
    '--safe-mode', 'true', '--executor-private-keys', executor.privateKey, '--utility-private-key', utility.privateKey,
    '--utility-wallet-monitor', 'false', '--log-level', 'warn', '--rpc-methods',
    'eth_chainId,eth_supportedEntryPoints,eth_estimateUserOperationGas']);
  const bundlerUrl = await localRelay(bridge, 'http://fixture-alto:3000');
  await awaitChain(bundlerUrl);
  const advertised = (await rpc(bundlerUrl, 'eth_supportedEntryPoints')).result;
  assert(advertised.some(address => address.toLowerCase() === point));
  phase = 'estimating and simulating the fixture wallet operation';

  const wallet = (await account.getAddress()).toLowerCase();
  const callData = account.interface.encodeFunctionData('executeBatch', [[{ target: await target.getAddress(), value: 0,
    data: target.interface.encodeFunctionData('record', [42]) }]]);
  const now = BigInt((await provider.getBlock('latest')).timestamp);
  const [verification, execution, paymasterValidation, postOperation, preVerification] = [800000n, 300000n, 800000n, 100000n, 100000n];
  const [priority, maxFee] = [1_000_000_000n, 3_000_000_000n];
  const header = concat([paymasterAddress, toBeHex(paymasterValidation, 16), toBeHex(postOperation, 16)]);
  const operation = { sender: wallet, nonce: await entry.getNonce(wallet, 0), initCode: '0x', callData,
    accountGasLimits: concat([toBeHex(verification, 16), toBeHex(execution, 16)]), preVerificationGas: preVerification,
    gasFees: concat([toBeHex(priority, 16), toBeHex(maxFee, 16)]), paymasterAndData: header, signature: '0x' };
  const permit = { reservationId: id('disconnected fixture reservation'), quoteDigest: id('disconnected fixture quote'),
    paymentAsset: id('test gas token'), maximumPaymentUnits: 1n, maximumNetworkWei: 10n ** 16n,
    validAfter: now - 2n, validUntil: now + 120n, revision: await paymaster.revision() };
  const revision = await account.ownerRevision();
  const digest = await paymaster.permitHash(operation, permit);
  operation.paymasterAndData = attachGasConsents({ header, permit }, owner.signingKey.sign(baseAccountAuthorizationHash(wallet, revision, digest)).serialized,
    treasury.signingKey.sign(digest).serialized);
  const userOperationHash = await entry.getUserOpHash(operation);
  operation.signature = owner.signingKey.sign(baseAccountAuthorizationHash(wallet, revision, userOperationHash)).serialized;
  const wire = { sender: wallet, nonce: toQuantity(operation.nonce), callData, callGasLimit: toQuantity(execution),
    verificationGasLimit: toQuantity(verification), preVerificationGas: toQuantity(preVerification), maxFeePerGas: toQuantity(maxFee),
    maxPriorityFeePerGas: toQuantity(priority), paymaster: paymasterAddress.toLowerCase(), paymasterData: '0x'+operation.paymasterAndData.slice(106),
    paymasterVerificationGasLimit: toQuantity(paymasterValidation), paymasterPostOpGasLimit: toQuantity(postOperation),
    signature: '0x'+'ff'.repeat(65) };
  const blockBefore = await provider.getBlockNumber();
  const estimated = await rpc(bundlerUrl, 'eth_estimateUserOperationGas', [wire, point]);
  const gasFields = ['preVerificationGas', 'verificationGasLimit', 'callGasLimit', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit'];
  const estimateWithinSignedLimits = !!estimated.result && gasFields.every(field =>
    typeof estimated.result[field] === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(estimated.result[field]) &&
    BigInt(estimated.result[field]) <= BigInt(wire[field]));
  const bundleCall = candidate => provider.call({ to: point, from: signer.address, gasLimit: 5_000_000,
    data: new Interface(compiledEntry.interface.fragments).encodeFunctionData('handleOps', [[candidate], signer.address]) });
  const [bundleSimulation, accountBalance] = await Promise.all([
    bundleCall(operation), provider.getBalance(wallet),
  ]);
  await assert.rejects(bundleCall({ ...operation, signature: wire.signature }), { code: 'CALL_EXCEPTION' });
  assert.equal(bundleSimulation, '0x');
  assert.equal(accountBalance, 0n);
  assert.equal(await provider.getBlockNumber(), blockBefore);
  assert.equal(await paymaster.usedReservations(permit.reservationId), false);
  evidence = { observedAt: new Date().toISOString(),
    status: estimateWithinSignedLimits ? 'LOCAL_ALTO_ESTIMATE_WITHIN_SIGNED_LIMITS' : 'LOCAL_ALTO_ESTIMATE_UNQUALIFIED',
    altoImage, anvilImage, isolatedChainId: '8453', entryPoint: point, safeModeConfigured: true, estimate: estimated.result ?? null,
    estimateWithinSignedLimits,
    rejection: estimated.error ? { code: estimated.error.code, message: estimated.error.message } : null,
    exactSignedEntryPointCallPassed: true, placeholderRejectedByEntryPoint: true, fixtureWalletEth: '0', reservationSpent: false,
    onlyPlaceholderSignatureSentToBundler: true, userOperationSubmitted: false, liveNetworkOrProductionSigningUsed: false };
} catch (error) {
  throw Error(`Local qualification stopped while ${phase}: ${error.shortMessage ?? error.message}`);
} finally {
  provider?.destroy();
  for (const relay of loopbackRelays) { relay.close(); relay.closeAllConnections(); }
  const running = docker(['ps', '-aq', '--filter', `network=${network}`]).split(/\s+/).filter(Boolean);
  for (const container of containers.filter(id => running.some(s => id.startsWith(s)))) docker(['stop', container]);
  docker(['network', 'rm', network]);
}
assert(evidence);
evidence.disposableNetworkRemoved = true;
await writeFile(report, JSON.stringify(evidence, null, 2)+'\n', { flag: 'wx' });
console.log(evidence.status);
if (!evidence.estimateWithinSignedLimits) process.exitCode = 1;
