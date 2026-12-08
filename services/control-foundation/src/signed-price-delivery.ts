import { createHash, createHmac } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { chainlinkStreamsV3Feed, pythUsdcFeed } from './base-launch-providers.ts';

const maximumResponseBytes = 256 * 1024;
const maximumAgeSeconds = 300;
const emptyBodyHash = createHash('sha256').update('').digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/i;
const bearer = /^[A-Za-z0-9._~+/-]+={0,2}(?![\s\S])/;

interface PriceDeliveryConfiguration {
  pythApiKey: string;
  chainlinkApiKey: string;
  chainlinkApiSecret: string;
  chainlinkFeedId: string;
}

async function getJson(url: URL, headers: HeadersInit, transport: typeof fetch): Promise<unknown> {
  const response = await transport(url, {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(8_000), cache: 'no-store',
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error('Report request rejected');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maximumResponseBytes) {
        await reader.cancel();
        throw Error('Report response exceeded limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

function reportDigest(value: unknown): string {
  if (typeof value !== 'string') throw Error('Invalid binary report');
  const hex = value.startsWith('0x') ? value.slice(2) : value;
  if (!hex.length || hex.length % 2 || /[^a-f0-9]/i.test(hex)) throw Error('Invalid binary report');
  return createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
}

function timestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw Error('Invalid report timestamp');
  return value;
}

/** One authenticated read per vendor. The result is transport evidence only.
 * Caller controls the licensed feed, credential source and invocation cadence.
 * No payload leaves this process or becomes an approved valuation. */
export async function checkSignedPriceDelivery(
  configuration: PriceDeliveryConfiguration, transport: typeof fetch = fetch, now: () => number = Date.now,
) {
  const { pythApiKey, chainlinkApiKey, chainlinkApiSecret, chainlinkFeedId } = configuration;
  if (!bearer.test(pythApiKey) || pythApiKey.length > 2048 || !uuid.test(chainlinkApiKey) ||
      !chainlinkApiSecret || chainlinkApiSecret.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(chainlinkApiSecret) ||
      !chainlinkStreamsV3Feed.test(chainlinkFeedId)) throw Error('Invalid price-provider configuration');

  const requestedAtMs = timestamp(now());
  const hermes = new URL('https://pyth.dourolabs.app/hermes/v2/updates/price/latest');
  hermes.search = new URLSearchParams({ 'ids[]': pythUsdcFeed.slice(2), encoding: 'hex', parsed: 'true' }).toString();
  const streams = new URL('https://api.dataengine.chain.link/api/v1/reports/latest');
  streams.searchParams.set('feedID', chainlinkFeedId);
  const request = ['GET', streams.pathname + streams.search, emptyBodyHash, chainlinkApiKey, requestedAtMs].join(' ');
  const signature = createHmac('sha256', chainlinkApiSecret).update(request).digest('hex');

  try {
    const [hermesResponse, streamsResponse] = await Promise.all([
      getJson(hermes, { Accept: 'application/json', Authorization: 'Bearer ' + pythApiKey }, transport),
      getJson(streams, {
        Accept: 'application/json', Authorization: chainlinkApiKey,
        'X-Authorization-Timestamp': String(requestedAtMs), 'X-Authorization-Signature-SHA256': signature,
      }, transport),
    ]);
    const pyth = chainObject(hermesResponse);
    const binary = chainObject(pyth.binary);
    if (binary.encoding !== 'hex' || !Array.isArray(binary.data) || binary.data.length === 0 ||
        !Array.isArray(pyth.parsed) || pyth.parsed.length !== 1) throw Error('Unexpected Hermes response shape');
    const parsed = chainObject(pyth.parsed[0]);
    if (parsed.id !== pythUsdcFeed.slice(2) && parsed.id !== pythUsdcFeed) throw Error('Unexpected Hermes feed');
    const pythPublishedAt = timestamp(chainObject(parsed.price).publish_time);

    const report = chainObject(chainObject(streamsResponse).report);
    const chainlinkPublishedAt = timestamp(report.observationsTimestamp);
    if (report.feedID !== chainlinkFeedId || timestamp(report.validFromTimestamp) > chainlinkPublishedAt)
      throw Error('Unexpected Data Streams feed or report window');

    const observedAtMs = timestamp(now());
    if (observedAtMs < requestedAtMs) throw Error('Clock moved backwards');
    const observedAt = Math.floor(observedAtMs / 1000);
    for (const publishedAt of [pythPublishedAt, chainlinkPublishedAt]) {
      if (publishedAt > observedAt || observedAt - publishedAt > maximumAgeSeconds) throw Error('Price report outside freshness window');
    }
    return {
      status: 'AUTHENTICATED_REPORTS_RETRIEVED' as const, requestedAtMs, observedAtMs,
      sources: [
        { product: 'PYTH_CORE_HERMES', feedId: pythUsdcFeed, publishedAt: pythPublishedAt,
          reportDigests: binary.data.map(reportDigest) },
        { product: 'CHAINLINK_DATA_STREAMS', feedId: chainlinkFeedId, publishedAt: chainlinkPublishedAt,
          reportDigests: [reportDigest(report.fullReport)] },
      ],
    };
  } catch {
    // Fetch errors and vendor responses can contain credentials, signatures or reports.
    throw Error('Authenticated price delivery check failed');
  }
}
