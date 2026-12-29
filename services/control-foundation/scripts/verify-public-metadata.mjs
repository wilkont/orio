import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const endpoint = 'https://0yer5gvdw3.execute-api.us-east-1.amazonaws.com';
const paths = ['/health', '/ready', '/v1/protocol/policy', '/v1/protocol/master'];
const digest = /^[a-f0-9]{64}(?![\s\S])/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const maximumBodyBytes = 64 * 1024;

/** Verify only the existing four public GET routes and one admitted two-request burst. */
export async function verifyPublicMetadata(baselineBytes, expectedBaselineSha256, {
  fetchResponse = fetch, pause = delay,
} = {}) {
  if (!Buffer.isBuffer(baselineBytes) || baselineBytes.length > maximumBodyBytes ||
      !digest.test(expectedBaselineSha256) || sha256(baselineBytes) !== expectedBaselineSha256) {
    throw Error('Public metadata baseline does not match its reviewed digest');
  }
  const baseline = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(baselineBytes));
  if (baseline?.financialExecutionEnabled !== false || !Array.isArray(baseline.serial) ||
      baseline.serial.length !== paths.length || baseline.serial.some((entry, index) =>
        entry?.path !== paths[index] || entry.http !== 200 || typeof entry.bodySha256 !== 'string' || !digest.test(entry.bodySha256))) {
    throw Error('Expected a reviewed read-only public metadata baseline for all four routes');
  }
  const expected = new Map(baseline.serial.map(entry => [entry.path, entry.bodySha256]));

  const check = async path => {
    const response = await fetchResponse(endpoint + path, {
      method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw Error(`Public metadata ${path} returned HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        length += chunk.value.length;
        if (length > maximumBodyBytes) throw Error(`Public metadata ${path} response exceeded its size limit`);
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = Buffer.concat(chunks, length);
    const bodySha256 = sha256(bytes);
    if (bodySha256 !== expected.get(path)) throw Error(`Public metadata ${path} differs from its reviewed response`);
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (path === '/ready' && (body?.status !== 'ok' || body.service !== 'protocol-metadata')) {
      throw Error('Public metadata readiness did not confirm the protocol reader was ready');
    }
    if (path.startsWith('/v1/') && body?.financialExecutionEnabled !== false) {
      throw Error(`Public metadata ${path} no longer declares execution paused`);
    }
    return { path, http: 200, bodySha256 };
  };

  const serial = [];
  for (const path of paths) {
    if (serial.length) await pause(1100);
    serial.push(await check(path));
  }
  // Leave time for the gateway's one-request-per-second bucket to refill to two.
  await pause(2300);
  const pair = await Promise.all(['/ready', '/v1/protocol/master'].map(check));
  return { status: 'PUBLIC_METADATA_READ_ONLY_VERIFIED', checkedAt: new Date().toISOString(),
    expectedBaselineSha256, endpoint, financialExecutionEnabled: false, serial, pair };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [baselinePath, expectedBaselineSha256, outputPath] = process.argv.slice(2);
    if (process.argv.length !== 5 || !baselinePath || !outputPath?.endsWith('.json')) {
      throw Error('Supply a baseline receipt, its reviewed SHA-256 and a new JSON receipt path');
    }
    const result = await verifyPublicMetadata(await readFile(baselinePath), expectedBaselineSha256);
    await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('All four public metadata routes and the two-request burst matched the read-only baseline.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Public metadata verification failed');
    process.exitCode = 1;
  }
}
