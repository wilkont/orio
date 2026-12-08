import { baseWalletEntryPoint, HttpsBaseBundlerGasReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { qualifyBundler } from '../../services/control-foundation/src/bundler-qualification.ts';
import { chainObject, chainQuantity } from '../../services/control-foundation/src/chain-evidence.ts';
import { gasDigest, gasUnits } from '../../services/control-foundation/src/gas-policy.ts';

const tiers = ['slow', 'standard', 'fast'];
const maxObservationAgeMs = 60_000;

export function pimlicoFeeTierFor(provider) {
  const tier = provider.pimlicoFeeTier;
  const hostname = new URL(provider.endpoint).hostname;
  if ((tier !== undefined || hostname === 'api.pimlico.io' || hostname === 'public.pimlico.io') && !tiers.includes(tier))
    throw Error('A reviewed Pimlico fee tier is required');
  return tier;
}

export function readPimlicoFeeRecommendation(response, tier) {
  if (!tiers.includes(tier)) throw Error('A reviewed Pimlico fee tier is required');
  const price = chainObject(chainObject(response)[tier]);
  const fee = chainQuantity(price.maxFeePerGas);
  const priority = chainQuantity(price.maxPriorityFeePerGas);
  if (fee === 0n || fee >= 1n << 128n || priority > fee) throw Error('Invalid Pimlico fee recommendation');
  return { tier, maxFeePerGasWei: String(fee), maxPriorityFeePerGasWei: String(priority) };
}

/** Read the trusted bundler's fee recommendation before quoting or reserving funds. */
export async function observePimlicoBaseWalletFees(configuration, { clock = Date.now, fetchImplementation } = {}) {
  const provider = structuredClone(configuration);
  const tier = pimlicoFeeTierFor(provider);
  if (!tier) throw Error('A reviewed Pimlico fee tier is required');
  const startedAt = clock();
  const reader = new HttpsBaseBundlerGasReader(provider, fetchImplementation);
  await qualifyBundler(reader, { chainId: '8453', entryPointAddress: baseWalletEntryPoint, entryPointVersion: '0.8' },
    new Date(startedAt).toISOString());
  const prices = readPimlicoFeeRecommendation(await reader.pimlicoGasPrices(), tier);
  const observedAt = clock();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !Number.isSafeInteger(observedAt) ||
      observedAt < startedAt || observedAt - startedAt >= maxObservationAgeMs) throw Error('Pimlico fee observation expired');
  const facts = { chainId: '8453', sourceId: reader.sourceId, observedAt, ...prices };
  return { ...facts, digest: gasDigest(['ORIO-PIMLICO-BASE-FEES/v1', facts]) };
}

export function bindPimlicoBaseWalletFees(observation, basisDigest, policy, now, expiresAt) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) throw Error('Invalid Pimlico fee observation');
  const { digest, chainId, sourceId, observedAt, tier, maxFeePerGasWei, maxPriorityFeePerGasWei } = observation;
  const facts = { chainId, sourceId, observedAt, tier, maxFeePerGasWei, maxPriorityFeePerGasWei };
  if (Object.keys(observation).length !== 7 || chainId !== '8453' || !tiers.includes(tier) ||
      typeof sourceId !== 'string' || sourceId.trim() !== sourceId || !sourceId || sourceId.length > 128 ||
      !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > now || now - observedAt >= maxObservationAgeMs ||
      !Number.isFinite(expiresAt) || expiresAt > observedAt + maxObservationAgeMs ||
      digest !== gasDigest(['ORIO-PIMLICO-BASE-FEES/v1', facts])) throw Error('Invalid or expired Pimlico fee observation');
  const fee = gasUnits(maxFeePerGasWei, true), priority = gasUnits(maxPriorityFeePerGasWei);
  if (priority > fee || fee >= 1n << 128n || fee > gasUnits(policy.maxFeePerGasWei, true) ||
      priority > gasUnits(policy.maxPriorityFeePerGasWei)) throw Error('Pimlico recommendation exceeds the proposed fee limits');
  return gasDigest(['ORIO-BASE-WALLET-BUNDLER-FEE-BASIS/v1', basisDigest, digest]);
}
