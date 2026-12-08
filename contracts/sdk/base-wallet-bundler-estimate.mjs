import { baseWalletEntryPoint, HttpsBaseBundlerGasReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { qualifyBundler } from '../../services/control-foundation/src/bundler-qualification.ts';
import { chainObject, chainQuantity } from '../../services/control-foundation/src/chain-evidence.ts';
import { gasDigest } from '../../services/control-foundation/src/gas-policy.ts';
import { verifyBaseWalletReadyForBundlerCheck } from './base-wallet-live-admission.mjs';

const quantity = integer => '0x' + BigInt(integer).toString(16);
const parts = packed => [quantity(packed.slice(0, 34)), quantity('0x' + packed.slice(34))];
const fields = ['callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit'];

/** Re-estimate a reserved operation through a trusted read-only bundler endpoint. */
export async function verifyBaseWalletBundlerEstimate(input, bundler, transports = {}) {
  const clock = input.clock ?? Date.now;
  const request = { ...structuredClone({ ...input, clock: undefined }), clock };
  const provider = structuredClone(bundler);
  const pimlicoTier = provider.pimlicoFeeTier;
  const hostname = new URL(provider.endpoint).hostname;
  if ((pimlicoTier !== undefined || hostname === 'api.pimlico.io' || hostname === 'public.pimlico.io') &&
      !['slow', 'standard', 'fast'].includes(pimlicoTier)) throw Error('A reviewed Pimlico fee tier is required');
  const { operation } = request;
  const proof = await verifyBaseWalletReadyForBundlerCheck(request, transports);
  const [verificationGasLimit, callGasLimit] = parts(operation.accountGasLimits);
  const [maxPriorityFeePerGas, maxFeePerGas] = parts(operation.gasFees);
  const [paymasterVerificationGasLimit, paymasterPostOpGasLimit] = parts('0x' + operation.paymasterAndData.slice(42, 106));
  const estimateInput = { sender: operation.sender, nonce: quantity(operation.nonce), callData: operation.callData,
    callGasLimit, verificationGasLimit, preVerificationGas: quantity(operation.preVerificationGas), maxFeePerGas,
    maxPriorityFeePerGas, paymaster: operation.paymasterAndData.slice(0, 42), paymasterVerificationGasLimit,
    paymasterPostOpGasLimit, paymasterData: '0x' + operation.paymasterAndData.slice(106) };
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
    const tier = chainObject(chainObject(await reader.pimlicoGasPrices())[pimlicoTier]);
    const requiredFee = chainQuantity(tier.maxFeePerGas);
    const requiredPriorityFee = chainQuantity(tier.maxPriorityFeePerGas);
    if (requiredFee === 0n || requiredPriorityFee > requiredFee || requiredFee > BigInt(maxFeePerGas) ||
        requiredPriorityFee > BigInt(maxPriorityFeePerGas)) throw Error('Pimlico recommendation does not fit the signed fee limits');
    feeRecommendation = { tier: pimlicoTier, maxFeePerGasWei: String(requiredFee), maxPriorityFeePerGasWei: String(requiredPriorityFee) };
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
