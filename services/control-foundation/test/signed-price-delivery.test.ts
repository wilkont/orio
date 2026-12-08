import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { pythUsdcFeed } from '../src/base-launch-providers.ts';
import { checkSignedPriceDelivery } from '../src/signed-price-delivery.ts';

const nowMs = 1_796_688_000_000;
const nowSeconds = nowMs / 1000;
const configuration = {
  pythApiKey: 'test-token', chainlinkApiKey: 'e7b9e12a-e376-49be-b067-32f22212b887',
  chainlinkApiSecret: 'test-streams-secret', chainlinkFeedId: '0x0003' + 'ab'.repeat(30),
};
const pythResponse = () => ({ binary: { encoding: 'hex', data: ['e843'] },
  parsed: [{ id: pythUsdcFeed.slice(2), price: { publish_time: nowSeconds - 300 } }] });
const streamsResponse = () => ({ report: { feedID: configuration.chainlinkFeedId,
  validFromTimestamp: nowSeconds - 10, observationsTimestamp: nowSeconds, fullReport: '0x1289' } });

test('retrieves the pinned feeds with isolated authentication and reports only digests', async () => {
  const seen: string[] = [];
  const transport: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const headers = new Headers(options?.headers);
    seen.push(url.hostname);
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.method, 'GET');
    if (url.hostname === 'pyth.dourolabs.app') {
      assert.equal(url.pathname, '/hermes/v2/updates/price/latest');
      assert.equal(url.searchParams.get('ids[]'), pythUsdcFeed.slice(2));
      assert.equal(headers.get('Authorization'), 'Bearer ' + configuration.pythApiKey);
      assert.equal(headers.get('X-Authorization-Signature-SHA256'), null);
      return Response.json(pythResponse());
    }
    assert.equal(url.hostname, 'api.dataengine.chain.link');
    const expectedPath = '/api/v1/reports/latest?feedID=' + configuration.chainlinkFeedId;
    assert.equal(url.pathname + url.search, expectedPath);
    assert.equal(headers.get('Authorization'), configuration.chainlinkApiKey);
    assert.equal(headers.get('X-Authorization-Timestamp'), String(nowMs));
    const hash = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const expected = createHmac('sha256', configuration.chainlinkApiSecret)
      .update(`GET ${expectedPath} ${hash} ${configuration.chainlinkApiKey} ${nowMs}`).digest('hex');
    assert.equal(headers.get('X-Authorization-Signature-SHA256'), expected);
    return Response.json(streamsResponse());
  };
  const result = await checkSignedPriceDelivery(configuration, transport, () => nowMs);
  assert.deepEqual(seen, ['pyth.dourolabs.app', 'api.dataengine.chain.link']);
  assert.equal(result.status, 'AUTHENTICATED_REPORTS_RETRIEVED');
  assert.equal(result.sources[0]?.publishedAt, nowSeconds - 300);
  assert.deepEqual(result.sources[1]?.reportDigests, [createHash('sha256').update(Buffer.from('1289', 'hex')).digest('hex')]);
  assert.doesNotMatch(JSON.stringify(result), /test-token|test-streams-secret|0x1289/);
});

test('fails closed on stale and incorrect feeds, malformed bytes, oversized responses and transport errors', async () => {
  const cases = [
    () => Response.json({ ...pythResponse(), parsed: [{ id: pythUsdcFeed, price: { publish_time: nowSeconds - 301 } }] }),
    () => Response.json({ ...pythResponse(), parsed: [{ id: 'other', price: { publish_time: nowSeconds } }] }),
    () => Response.json({ ...pythResponse(), binary: { encoding: 'hex', data: ['123'] } }),
    () => new Response('x'.repeat(256 * 1024 + 1)),
    () => Response.redirect('https://example.net'),
    () => new Response('test-token', { status: 401 }),
    () => { throw Error(configuration.pythApiKey); },
  ];
  for (const failure of cases) {
    const transport: typeof fetch = async input => String(input).includes('chain.link')
      ? Response.json(streamsResponse()) : failure();
    await assert.rejects(checkSignedPriceDelivery(configuration, transport, () => nowMs),
      { message: 'Authenticated price delivery check failed' });
  }
  const wrongWindow: typeof fetch = async input => String(input).includes('chain.link')
    ? Response.json({ report: { ...streamsResponse().report, observationsTimestamp: nowSeconds + 1 } })
    : Response.json(pythResponse());
  await assert.rejects(checkSignedPriceDelivery(configuration, wrongWindow, () => nowMs),
    { message: 'Authenticated price delivery check failed' });
  await assert.rejects(checkSignedPriceDelivery({ ...configuration, chainlinkApiKey: 'invalid\nvalue' }, async () => {
    assert.fail('Configuration must fail before a request');
  }), { message: 'Invalid price-provider configuration' });
});
