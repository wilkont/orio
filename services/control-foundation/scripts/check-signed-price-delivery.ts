import { checkSignedPriceDelivery } from '../src/signed-price-delivery.ts';

try {
  const result = await checkSignedPriceDelivery({
    pythApiKey: process.env.ORIO_PYTH_HERMES_API_KEY ?? '',
    chainlinkApiKey: process.env.ORIO_CHAINLINK_STREAMS_API_KEY ?? '',
    chainlinkApiSecret: process.env.ORIO_CHAINLINK_STREAMS_API_SECRET ?? '',
    chainlinkFeedId: process.env.ORIO_CHAINLINK_USDC_STREAM_ID ?? '',
  });
  console.log(JSON.stringify(result));
} catch (cause) {
  console.error(cause instanceof Error && cause.message === 'Invalid price-provider configuration'
    ? 'Authenticated price delivery requires both provider credentials and the licensed Chainlink USDC/USD feed ID.'
    : 'Authenticated price delivery check failed.');
  process.exitCode = 1;
}
