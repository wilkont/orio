import { readFile, stat, writeFile } from 'node:fs/promises';
import { prepareSignedPriceDeliveryAttachment } from '../src/signed-price-delivery.ts';

try {
  const [manifest, digest, stream, samples, output, ...extra] = process.argv.slice(2);
  if (!manifest || !digest || !stream || !samples || !output?.endsWith('.json') || extra.length)
    throw Error('Supply the runtime manifest, expected SHA-256, approved stream, sample JSON and new attachment path');
  if ((await stat(manifest)).size > 65_536 || (await stat(samples)).size > 256 * 1024)
    throw Error('Provider evidence inputs exceeded their limits');
  const [manifestBytes, samplesBytes] = await Promise.all([readFile(manifest), readFile(samples)]);
  if (samplesBytes.length > 256 * 1024) throw Error('Provider samples exceeded their limit');
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(samplesBytes));
  const attachment = prepareSignedPriceDeliveryAttachment(manifestBytes, digest, stream, parsed);
  await writeFile(output, JSON.stringify(attachment, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Wrote a private transport evidence attachment for owner review.');
} catch {
  console.error('Price-delivery attachment not written. Verify the pinned Base runtime, feed identity and authenticated sample history.');
  process.exitCode = 1;
}
