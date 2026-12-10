import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash,randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, ZeroHash, concat, id, keccak256, toBeHex, toQuantity } from 'ethers';
import { compileContracts } from './compile.mjs';
import { attachGasConsents } from '../sdk/gas-permit.mjs';
import { baseAccountAuthorizationHash } from '../sdk/base-wallet-signed-operation.mjs';
import { baseWalletDispatchWire } from '../sdk/base-wallet-dispatch-preparation.mjs';
import { rehearseHostedBaseWalletDispatchSender } from '../sdk/base-wallet-dispatch-sender.mjs';
import { baseWalletDispatchScopeDigest } from '../../services/control-foundation/src/base-wallet-dispatch-release.ts';
import { observeHostedBaseWalletDispatch } from '../sdk/base-wallet-dispatch-recovery.mjs';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';

const [report, mode, version] = process.argv.slice(2);
assert(process.argv.length <= 5 && report?.endsWith('.json') && (mode === undefined ||
  ['--isolated-submit', '--anvil-admission-check'].includes(mode)) && (version === undefined ||
  ['--alto-v1.2.8', '--alto-trace-candidate'].includes(version)),
  'Supply a new local JSON report path and an optional isolated mode and pinned image selection');
const localSubmission = mode !== undefined;
const anvilImage = 'ghcr.io/foundry-rs/foundry@sha256:8347b728d5d393dac1c018691b36f506d23b9dcd78341d40ea0fcb11c3a19cdd';
const gethImage = 'ethereum/client-go@sha256:5015dcab74ec5c9ef6584ada930ea353264a1c4e72383f256802e3178e10918c';
const point = '0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const network = `orio-alto-${randomUUID()}`;
const containers = [];
const loopbackRelays = [];
const docker = (args, input) => {
  try {
    return execFileSync('docker', args, { input, timeout: 20_000, encoding: 'utf8', stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw Error(`Docker ${args[0]} failed during isolated qualification`);
  }
};
function resolveAltoImage() {
  if (version === '--alto-v1.2.8') return 'ghcr.io/pimlicolabs/alto@sha256:f2661042aadefc6a4fc9c5826a14404f574c7ef2de76bdf83fe6a0829137b3c5';
  if (version !== '--alto-trace-candidate') return 'ghcr.io/pimlicolabs/alto@sha256:4c53ad1eb0dca773d1f7ec5bff6de4bf251c679aa1d97ae73ce43d14f53f06ad';
  assert.equal(mode, '--isolated-submit');
  const [image] = JSON.parse(docker(['image', 'inspect', 'orio-alto-trace-qualification:v1.2.8']));
  assert.equal(image.Config.Labels['org.orio.alto.scope'], 'local-trace-qualification');
  assert.match(image.Id, /^sha256:[a-f0-9]{64}$/);
  return image.Id;
}
const altoImage = resolveAltoImage();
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
async function rehearseIsolatedAltoSender(bundlerUrl,operation,userOperationHash,signedParams,validUntil){
  assert.match(bundlerUrl,/^http:\/\/127\.0\.0\.1:[0-9]+\/$/);
  const bundler={sourceId:'isolated-alto',endpoint:'https://fixture-alto.invalid/'};
  const fixtureDigest=label=>createHash('sha256').update(label).digest('hex');
  const contractSetDigest=fixtureDigest('isolated gateway fixture');
  const {digest:signedRequestDigest}=baseWalletDispatchWire(operation);
  const bundlerScopeDigest=baseWalletDispatchScopeDigest(contractSetDigest,bundler);
  const executionRef='eip155:8453:userop:'+userOperationHash.slice(2);
  const expiresAtMs=String(Number(validUntil)*1000);
  const claim={transactionId:'local-hosted-dispatch',operationId:'local-alto-operation',executionRef,
    admissionDigest:fixtureDigest('local admission'),reportSha256:fixtureDigest('local report'),archiveVersion:'local-fixture',
    signedEnvelopeDigest:fixtureDigest('local signed envelope'),signedRequestDigest,bundlerScopeDigest,expiresAtMs};
  const prepared={status:'HOSTED_BASE_WALLET_DISPATCH_CLAIM_PREPARED',claim,submitted:false,
    broadcastAuthorized:false,financialExecutionEnabled:false};
  const role='orio_base_wallet_dispatch_worker';
  let committed=false,posts=0;
  const connect=async()=>{
    let pending=false;
    return {
      async query(sql,parameters){
        if(sql.startsWith('SELECT current_database'))
          return {rows:[{db:'orio_base_ledger',login:role,effective:role,tls:true,primary:true}]};
        if(sql.includes('claim_hosted_base_wallet_dispatch')){
          assert.deepEqual(JSON.parse(parameters[0]),claim);
          if(committed)throw Error('Isolated ledger attempt already recorded');
          pending=true;
          return {rows:[{receipt:{status:'HOSTED_BASE_WALLET_DISPATCH_ATTEMPT_CONSUMED',executionRef,
            signedRequestDigest,bundlerScopeDigest,expiresAtMs,submitted:false,financialExecutionEnabled:false}}]};
        }
        if(sql==='COMMIT'){
          assert(pending);
          committed=true;
        }
        return {command:sql};
      },
      release(){},
    };
  };
  const send=()=>rehearseHostedBaseWalletDispatchSender(prepared,operation,bundler,contractSetDigest,{
    connect,clock:Date.now,exchange:async(url,init)=>{
      assert(committed);
      assert.equal(url,bundler.endpoint);
      assert.deepEqual(JSON.parse(init.body),{jsonrpc:'2.0',id:1,method:'eth_sendUserOperation',params:signedParams});
      posts++;
      return fetch(bundlerUrl,init);
    },
  });
  const receipt=await send();
  assert.equal(receipt.userOperationHash,userOperationHash);
  await assert.rejects(send(),/attempt already recorded/);
  assert.equal(posts,1);
  return {receipt,proof:{status:receipt.status,onePostAfterCommit:true,secondAttemptStoppedBeforePost:true,
    exactRequestDigest:signedRequestDigest,databaseClaimFixture:true}};
}

async function awaitChain(url) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const response = await rpc(url, 'eth_chainId').catch(() => null);
    if (response?.result === '0x2105') return;
    await delay(400);
  }
  throw Error('Isolated RPC did not start on the fixture chain');
}

async function startGeth(dump, bridge, executor) {
  const geth = runContainer(['--network-alias', 'fixture-geth', '--entrypoint', 'sh', gethImage, '-c', 'sleep 600']);
  const genesis = JSON.parse(docker(['exec', geth, 'geth', '--dev', 'dumpgenesis']));
  const snapshot = JSON.parse(gunzipSync(Buffer.from(dump.slice(2), 'hex'), { maxOutputLength: 8 * 1024 * 1024 }));
  genesis.config.chainId = 8453;
  genesis.gasLimit = toQuantity(30_000_000);
  genesis.timestamp = toQuantity(Math.floor(Date.now() / 1000));
  for (const [address, account] of Object.entries(snapshot.accounts)) {
    assert.match(address, /^0x[0-9a-f]{40}$/);
    const { balance, code, nonce, storage } = account;
    genesis.alloc[address.slice(2)] = { balance: toQuantity(BigInt(balance)), nonce: toQuantity(BigInt(nonce)),
      ...(code ? { code } : {}), ...(storage ? { storage } : {}) };
  }
  const put = (file, data) => docker(['exec', '-i', geth, 'sh', '-c', 'umask 077; cat > "$1"', 'sh', file], data);
  put('/tmp/orio-genesis.json', JSON.stringify(genesis));
  put('/tmp/orio-dev-password', randomUUID() + '\n');
  put('/tmp/orio-dev-key', executor.privateKey.slice(2));
  docker(['exec', geth, 'geth', '--datadir', '/tmp/orio-geth', '--password', '/tmp/orio-dev-password',
    'account', 'import', '/tmp/orio-dev-key']);
  docker(['exec', geth, 'geth', '--datadir', '/tmp/orio-geth', 'init', '/tmp/orio-genesis.json']);
  docker(['exec', '-d', geth, 'geth', '--dev', '--datadir', '/tmp/orio-geth', '--password', '/tmp/orio-dev-password',
    '--http', '--http.addr=0.0.0.0', '--http.vhosts=fixture-geth', '--http.api=eth,net,web3,debug', '--verbosity=0']);
  const privateUrl = 'http://fixture-geth:8545';
  const url = await localRelay(bridge, privateUrl);
  await awaitChain(url);
  return { url, privateUrl };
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
  let recoveryChainUrl=chainUrl;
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
  let entry = new Contract(point, compiledEntry.interface, signer);
  const governance = await deploy('src/ORIOGovernanceTimelock.sol', 'ORIOGovernanceTimelock', 5, [signer.address], [signer.address]);
  const gasSource = 'src/ORIOBaseGasContracts.sol';
  let paymaster = await deploy(gasSource, 'ORIOBaseTreasuryPaymaster', keccak256(entryCode), await governance.getAddress());
  const paymasterAddress = await paymaster.getAddress();
  let target = await deploy('test/GasExecutionTarget.sol', 'GasExecutionTarget');
  let account = await deploy(gasSource, 'ORIOBaseRecoverableGasAccount', keccak256(entryCode), paymasterAddress,
    keccak256(await provider.getCode(paymasterAddress)), owner.address,
    [Wallet.createRandom().address, Wallet.createRandom().address], 2, 2 * 24 * 60 * 60);
  const configure = paymaster.interface.encodeFunctionData('configure', [treasury.address, true, 0]);
  const stake = paymaster.interface.encodeFunctionData('addStake', [86_400]);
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
  let privateChain = 'http://fixture-chain:8545';
  if (mode === '--isolated-submit') {
    phase = 'starting Geth with the isolated Anvil state';
    const dump = await provider.send('anvil_dumpState', []);
    const geth = await startGeth(dump, bridge, executor);
    provider.destroy();
    provider = new JsonRpcProvider(geth.url, 8453, { cacheTimeout: -1, batchMaxCount: 1 });
    recoveryChainUrl=geth.url;
    privateChain = geth.privateUrl;
    entry = entry.connect(provider);
    paymaster = paymaster.connect(provider);
    target = target.connect(provider);
    account = account.connect(provider);
    assert.equal(await provider.getCode(point), entryCode);
    assert.equal(await paymaster.getDeposit(), 10n ** 18n);
  }
  const methods = ['eth_chainId', 'eth_supportedEntryPoints', 'eth_estimateUserOperationGas'];
  if (localSubmission) methods.push('eth_sendUserOperation', 'eth_getUserOperationReceipt');
  runContainer(['--network-alias', 'fixture-alto', altoImage, '--entrypoints', point, '--rpc-url', privateChain,
    '--safe-mode', 'true', '--executor-private-keys', executor.privateKey, '--utility-private-key', utility.privateKey,
    '--utility-wallet-monitor', 'false', '--log-level', 'warn', '--rpc-methods', methods.join(',')]);
  const bundlerUrl = await localRelay(bridge, 'http://fixture-alto:3000');
  await awaitChain(bundlerUrl);
  const advertised = (await rpc(bundlerUrl, 'eth_supportedEntryPoints')).result;
  assert(advertised.some(address => address.toLowerCase() === point));
  phase = 'estimating and simulating the fixture wallet operation';

  const wallet = (await account.getAddress()).toLowerCase();
  const callData = account.interface.encodeFunctionData('executeBatch', [[{ target: await target.getAddress(), value: 0,
    data: target.interface.encodeFunctionData('record', [42]) }]]);
  const now = BigInt(Math.max((await provider.getBlock('latest')).timestamp, Math.floor(Date.now() / 1000)));
  const [verification, execution, paymasterValidation, postOperation, preVerification] = [400000n, 300000n, 400000n, 100000n, 100000n];
  const [priority, maxFee] = [1_000_000_000n, 3_000_000_000n];
  const header = concat([paymasterAddress, toBeHex(paymasterValidation, 16), toBeHex(postOperation, 16)]);
  const operation = { sender: wallet, nonce: await entry.getNonce(wallet, 0), initCode: '0x', callData,
    accountGasLimits: concat([toBeHex(verification, 16), toBeHex(execution, 16)]), preVerificationGas: preVerification,
    gasFees: concat([toBeHex(priority, 16), toBeHex(maxFee, 16)]), paymasterAndData: header, signature: '0x' };
  const permit = { reservationId: id('disconnected fixture reservation'), quoteDigest: id('disconnected fixture quote'),
    paymentAsset: id('test gas token'), maximumPaymentUnits: 1n, maximumNetworkWei: 10n ** 16n,
    validAfter: now - 10n, validUntil: now + 120n, revision: await paymaster.revision() };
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
    altoImage, anvilImage, ...(mode === '--isolated-submit' ? { gethImage } : {}), isolatedChainId: '8453', entryPoint: point,
    safeModeConfigured: true, estimate: estimated.result ?? null,
    estimateWithinSignedLimits,
    rejection: estimated.error ? { code: estimated.error.code, message: estimated.error.message } : null,
    exactSignedEntryPointCallPassed: true, placeholderRejectedByEntryPoint: true, fixtureWalletEth: '0', reservationSpent: false,
    onlyPlaceholderSignatureSentToBundler: true, userOperationSubmitted: false, liveNetworkOrProductionSigningUsed: false };
  if (localSubmission && estimateWithinSignedLimits) {
    phase = 'checking safe-mode admission on the disconnected fixture chain';
    const depositBefore = await paymaster.getDeposit();
    const verifySingleCharge = async () => {
      const operations = await entry.queryFilter(entry.filters.UserOperationEvent(userOperationHash), blockBefore);
      assert.equal(operations.length, 1);
      assert.equal(operations[0].args.success, true);
      const actualGasCost = operations[0].args.actualGasCost;
      const remaining = await paymaster.getDeposit();
      assert(actualGasCost > 0n && actualGasCost <= permit.maximumNetworkWei);
      assert.equal(depositBefore - remaining, actualGasCost);
      assert.equal(await target.value(), 42n);
      assert.equal(await provider.getBalance(wallet), 0n);
      assert.equal(await paymaster.usedReservations(permit.reservationId), true);
      const charges = await paymaster.queryFilter(paymaster.filters.GasReservationConsumed(permit.reservationId), blockBefore);
      assert.equal(charges.length, 1);
      assert.equal(charges[0].args.userOpHash, userOperationHash);
      return { remaining, actualGasCost, transactionHash: operations[0].transactionHash, matchingReservationEvents: charges.length };
    };
    const signedParams = [{ ...wire, signature: operation.signature }, point];
    if (version === '--alto-trace-candidate') {
      const invalid = await rpc(bundlerUrl, 'eth_sendUserOperation', [wire, point]);
      assert(invalid.error, 'Expected the safe validator to reject the invalid account signature');
      assert.equal(await paymaster.usedReservations(permit.reservationId), false);
      evidence.invalidSignatureRejectedByBundler = { code: invalid.error.code, message: invalid.error.message };
    }
    let submitted;
    if (version === '--alto-trace-candidate') {
      const sender=await rehearseIsolatedAltoSender(bundlerUrl,operation,userOperationHash,signedParams,permit.validUntil);
      evidence.hostedSender=sender.proof;
      submitted={result:sender.receipt.userOperationHash};
    } else {
      submitted=await rpc(bundlerUrl,'eth_sendUserOperation',signedParams);
    }
    evidence.onlyPlaceholderSignatureSentToBundler = false;
    if (submitted.error) {
      assert.equal(await paymaster.getDeposit(), depositBefore);
      assert.equal(await paymaster.usedReservations(permit.reservationId), false);
      evidence.status = 'LOCAL_ALTO_ADMISSION_REJECTED';
      evidence.admissionRejection = { code: submitted.error.code, message: submitted.error.message };
      const checkedAddress = /un-deployed contract address (0x[0-9a-f]{40})/i.exec(submitted.error.message ?? '')?.[1]?.toLowerCase();
      if (checkedAddress) {
        if (checkedAddress === owner.address.toLowerCase()) evidence.admissionRejection.addressRole = 'WALLET_OWNER';
        else if (checkedAddress === treasury.address.toLowerCase()) evidence.admissionRejection.addressRole = 'TREASURY_SIGNER';
      }
      if (mode === '--isolated-submit') {
        // Execute the same synthetic operation directly to isolate EntryPoint
        // and paymaster behavior from the bundler's rejected submission.
        phase = 'verifying the separate direct EntryPoint control';
        await settle(entry.connect(executor.connect(provider)).handleOps([operation], executor.address, { gasLimit: 5_000_000 }));
        const charge = await verifySingleCharge();
        await assert.rejects(bundleCall(operation), { code: 'CALL_EXCEPTION' });
        assert.equal(await paymaster.getDeposit(), charge.remaining);
        evidence.directEntryPointControl = { included: true, transactionHash: charge.transactionHash,
          actualGasCostWei: String(charge.actualGasCost), matchingReservationEvents: charge.matchingReservationEvents,
          duplicateReverted: true, duplicateDebited: false };
      }
    } else {
      assert.equal(submitted.result, userOperationHash);
      evidence.userOperationSubmitted = true;
      let receipt;
      for (let attempt = 0; attempt < 18; attempt++) {
        receipt = (await rpc(bundlerUrl, 'eth_getUserOperationReceipt', [userOperationHash])).result;
        if (receipt) break;
        await delay(500);
      }
      assert(receipt?.success === true && receipt.userOpHash === userOperationHash, 'Expected a successful local bundler receipt');
      const charge = await verifySingleCharge();
      assert.equal(BigInt(receipt.actualGasCost), charge.actualGasCost);
      assert.equal(receipt.receipt.transactionHash, charge.transactionHash);
      const replay = await rpc(bundlerUrl, 'eth_sendUserOperation', signedParams);
      assert(replay.error || replay.result === userOperationHash, 'Duplicate returned a different operation hash');
      assert.equal(await paymaster.getDeposit(), charge.remaining);
      phase = 'recovering the synthetic wallet operation from finalized history';
      const recoveredAt=String(BigInt(receipt.receipt.blockNumber));
      const scanFrom=String(Math.max(1,blockBefore));
      const fixtureMiner=utility.connect(provider);
      provider.pollingInterval=150;
      let finalityAdvanceBlocks=0;
      for(;finalityAdvanceBlocks<64;finalityAdvanceBlocks++){
        const finalized=(await rpc(recoveryChainUrl,'eth_getBlockByNumber',['finalized',false])).result;
        if(finalized&&BigInt(finalized.number)>=BigInt(recoveredAt))break;
        if(mode==='--isolated-submit')await settle(fixtureMiner.sendTransaction({to:utility.address,value:0n}));
        else await provider.send('anvil_mine',[1]);
      }
      const facts={chainId:'8453',userOperationHash,sender:wallet,blockNumber:scanFrom};
      const admissionDigest=gasDigest(facts);
      const proofBytes=Buffer.from(JSON.stringify({schemaVersion:1,firstProvider:'fixture-one',secondProvider:'fixture-two',
        operation:{nonce:String(operation.nonce),paymaster:paymasterAddress.toLowerCase()},report:{...facts,digest:admissionDigest,
         status:'BASE_SIGNED_WALLET_STATE_PREREQUISITES_MET',entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false}}));
      const expectedProofSha256=createHash('sha256').update(proofBytes).digest('hex');
      const lookUp=await observeHostedBaseWalletDispatch({proofBytes,expectedProofSha256,fromBlock:scanFrom,throughBlock:recoveredAt,
        first:{sourceId:'fixture-one',endpoint:'https://fixture-one.invalid/'},second:{sourceId:'fixture-two',endpoint:'https://fixture-two.invalid/'},
        binding:{status:'HOSTED_BASE_WALLET_BINDING_RECORDED',reportSha256:expectedProofSha256,admissionDigest,
         executionRef:'eip155:8453:userop:'+userOperationHash.slice(2),broadcastAuthorized:false,financialExecutionEnabled:false}},
      {fetch:async(_url,init)=>{
        assert(['eth_chainId','eth_getBlockByNumber','eth_getLogs','eth_getTransactionReceipt'].includes(JSON.parse(init.body).method));
        return fetch(recoveryChainUrl,init);
      }});
      assert.equal(lookUp.status,'FINALIZED_WALLET_DISPATCH_OBSERVED');
      assert.equal(lookUp.receipt.transactionHash,charge.transactionHash);
      assert.equal(lookUp.receipt.entryPointDebitWei,String(charge.actualGasCost));
      assert.equal(lookUp.retryAuthorized,false);
      evidence.dispatchRecovery={status:lookUp.status,blockNumber:lookUp.receipt.blockNumber,blockHash:lookUp.receipt.blockHash,
        transactionHash:lookUp.receipt.transactionHash,entryPointDebitWei:lookUp.receipt.entryPointDebitWei,
        bothViewsUseOneIsolatedChain:true,finalityAdvanceBlocks,retryAuthorized:false};
      assert.equal(await paymaster.getDeposit(), charge.remaining);
      Object.assign(evidence, { status: 'LOCAL_ALTO_ADMISSION_AND_CHARGE_VERIFIED', reservationSpent: true,
        localReceiptTransactionHash: charge.transactionHash, actualGasCostWei: String(charge.actualGasCost),
        matchingReservationEvents: charge.matchingReservationEvents,
        duplicateDisposition: replay.error ? 'REJECTED' : 'ORIGINAL_HASH', duplicateDebited: false });
    }
  }
} catch (error) {
  throw Error(`Local qualification stopped while ${phase}: ${error.shortMessage ?? error.message}`);
} finally {
  provider?.destroy();
  for (const relay of loopbackRelays) { relay.close(); relay.closeAllConnections(); }
  const remainingContainers = () => docker(['ps', '-aq', '--no-trunc', '--filter', `network=${network}`])
    .split(/\s+/).filter(Boolean);
  // An --rm container may exit while the relays close. Recheck before treating removal as failed.
  for (const container of remainingContainers().filter(id => containers.includes(id))) {
    try {
      docker(['rm', '-f', container]);
    } catch (error) {
      if (remainingContainers().includes(container)) throw error;
    }
  }
  docker(['network', 'rm', network]);
}
assert(evidence);
evidence.disposableNetworkRemoved = true;
await writeFile(report, JSON.stringify(evidence, null, 2)+'\n', { flag: 'wx' });
console.log(evidence.status);
if (!evidence.estimateWithinSignedLimits || (localSubmission && evidence.status !== 'LOCAL_ALTO_ADMISSION_AND_CHARGE_VERIFIED'))
  process.exitCode = 1;
