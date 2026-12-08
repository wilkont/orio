import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyPublicMetadata } from '../scripts/verify-public-metadata.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bodies = new Map([
  ['/health', '{"status":"ok"}'],
  ['/ready', '{"status":"ok","service":"protocol-metadata"}'],
  ['/v1/protocol/policy', '{"financialExecutionEnabled":false,"conversion":{}}'],
  ['/v1/protocol/master', '{"master":{},"financialExecutionEnabled":false}'],
]);
const baseline = Buffer.from(JSON.stringify({ financialExecutionEnabled: false,
  serial: [...bodies].map(([path, body]) => ({ path, http: 200, bodySha256: sha256(body) })),
}));

function source(failOnBurst = false) {
  let outstanding = 0;
  const requests = [];
  const pauses = [];
  return {
    requests, pauses,
    options: {
      pause: async ms => { pauses.push(ms); },
      fetchResponse: async (url, { redirect }) => {
        const { origin, pathname } = new URL(url);
        assert.equal(origin, 'https://0yer5gvdw3.execute-api.us-east-1.amazonaws.com');
        assert.equal(redirect, 'error');
        requests.push(pathname);
        const throttled = ++outstanding > 1 && failOnBurst;
        await Promise.resolve();
        outstanding--;
        return throttled ? new Response('{"message":"Service Unavailable"}', { status: 503 }) : new Response(bodies.get(pathname));
      },
    },
  };
}

test('metadata smoke test verifies the serial route responses and the admitted concurrent pair', async () => {
  const fixture = source();
  const result = await verifyPublicMetadata(baseline, sha256(baseline), fixture.options);
  assert.equal(result.financialExecutionEnabled, false);
  assert.deepEqual(fixture.requests, [...bodies.keys(), '/ready', '/v1/protocol/master']);
  assert.deepEqual(result.pair.map(row => row.path), ['/ready', '/v1/protocol/master']);
  assert.deepEqual(fixture.pauses, [1100, 1100, 1100, 2300]);
});

test('metadata smoke test catches Lambda saturation that passes all four serial checks', async () => {
  const fixture = source(true);
  await assert.rejects(verifyPublicMetadata(baseline, sha256(baseline), fixture.options), /master returned HTTP 503/);
  assert.equal(fixture.requests.length, 6);
});

test('an unpinned or changed public response cannot produce a passing receipt', async () => {
  const fixture = source();
  await assert.rejects(verifyPublicMetadata(baseline, '0'.repeat(64), fixture.options), /reviewed digest/);
  assert.equal(fixture.requests.length, 0);
  await assert.rejects(verifyPublicMetadata(baseline, sha256(baseline), {
    ...fixture.options, fetchResponse: async () => new Response('{"status":"healthy"}'),
  }), /differs from its reviewed response/);
});
