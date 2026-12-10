import { baseWalletEntryPoint, HttpsBaseBundlerGasReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { qualifyBundler } from '../../services/control-foundation/src/bundler-qualification.ts';
import { chainObject, chainQuantity } from '../../services/control-foundation/src/chain-evidence.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { verifyBaseWalletReadyForBundlerCheck } from './base-wallet-live-admission.mjs';
import { pimlicoFeeTierFor, readPimlicoFeeRecommendation } from './base-wallet-pimlico-fees.mjs';

const quantity = integer => '0x' + BigInt(integer).toString(16);
const parts = packed => [quantity(packed.slice(0, 34)), quantity('0x' + packed.slice(34))];
const fields = ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit'];

export function baseBundlerWalletFields(operation) {
  const [verificationGasLimit, callGasLimit] = parts(operation.accountGasLimits);
  const [maxPriorityFeePerGas, maxFeePerGas] = parts(operation.gasFees);
  const [paymasterVerificationGasLimit, paymasterPostOpGasLimit] = parts('0x' + operation.paymasterAndData.slice(42, 106));
  return { sender: operation.sender, nonce: quantity(operation.nonce), callData: operation.callData,
    callGasLimit, verificationGasLimit, preVerificationGas: quantity(operation.preVerificationGas), maxFeePerGas,
    maxPriorityFeePerGas, paymaster: operation.paymasterAndData.slice(0, 42), paymasterVerificationGasLimit,
    paymasterPostOpGasLimit, paymasterData: '0x' + operation.paymasterAndData.slice(106) };
}

/** Re-estimate a reserved operation through a trusted read-only bundler endpoint. */
export async function verifyBaseWalletBundlerEstimate(input, bundler, transports = {}) {
  const clock = input.clock ?? Date.now;
  const request = { ...structuredClone({ ...input, clock: undefined }), clock };
  const provider = structuredClone(bundler);
  const pimlicoTier = pimlicoFeeTierFor(provider);
  const quotedBundler = request.quoteInput.estimate.pimlicoFeeObservation;
  if (pimlicoTier && quotedBundler === undefined) throw Error('Pimlico estimate requires a fee observation in the authorized quote');
  if (quotedBundler !== undefined &&
      (quotedBundler?.sourceId !== provider.sourceId || quotedBundler?.tier !== pimlicoTier))
    throw Error('Bundler does not match the authorized quote fee basis');
  const { operation } = request;
  const proof = await verifyBaseWalletReadyForBundlerCheck(request, transports);
  const estimateInput = baseBundlerWalletFields(operation);
  const {maxFeePerGas,maxPriorityFeePerGas}=estimateInput;
  const requireFreshQuote = () => {
    const now = clock();
    if (!Number.isSafeInteger(now) || now >= Date.parse(request.reservation.quote.expiresAt))
      throw Error('Base bundler estimate outlasted the quote or canonical wallet check');
    const age = BigInt(Math.floor(now / 1000)) - BigInt(proof.blockTimestamp);
    if (age < 0n || age > 15n) throw Error('Base bundler estimate outlasted the quote or canonical wallet check');
    return now;
  };
  const reader = new HttpsBaseBundlerGasReader(provider, transports.bundlerFetch);
  await qualifyBundler(reader, { chainId: '8453', entryPointAddress: baseWalletEntryPoint, entryPointVersion: '0.8' },
    new Date(requireFreshQuote()).toISOString());
  requireFreshQuote();
  let feeRecommendation;
  if (pimlicoTier) {
    feeRecommendation = readPimlicoFeeRecommendation(await reader.pimlicoGasPrices(), pimlicoTier);
    if (BigInt(feeRecommendation.maxFeePerGasWei) > BigInt(maxFeePerGas) ||
        BigInt(feeRecommendation.maxPriorityFeePerGasWei) > BigInt(maxPriorityFeePerGas))
      throw Error('Pimlico recommendation does not fit the signed fee limits');
    requireFreshQuote();
  }
  const response = chainObject(await reader.estimate(estimateInput));
  const gas = Object.fromEntries(fields.map(field => {
    const estimate = chainQuantity(response[field]);
    if (estimate > BigInt(estimateInput[field]) || (field !== 'paymasterPostOpGasLimit' && estimate === 0n))
      throw Error(`Bundler estimate does not fit signed ${field}`);
    return [field, String(estimate)];
  }));
  const observedAt = requireFreshQuote();
  const facts = { readinessDigest: proof.digest, userOperationHash: proof.userOperationHash,
    quoteDigest: proof.quoteDigest, sourceId: provider.sourceId, observedAt, gas,
    ...(feeRecommendation ? { feeRecommendation } : {}) };
  return { ...facts, digest: gasDigest(facts), status: 'BASE_BUNDLER_GAS_ESTIMATE_WITHIN_SIGNED_LIMITS',
    entryPointValidationVerified: false, bundlerAdmissionVerified: false, submitted: false };
}
