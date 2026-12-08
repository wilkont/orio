import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { prepareBaseOwnerKeyCandidate } from '../src/base-release-owner-key.ts';

const [input, keyArn, publicKeySha256, signerId, principalId, output] = process.argv.slice(2);
if (process.argv.length !== 8 || !input || !keyArn || !publicKeySha256 || !signerId || !principalId || !output?.endsWith('.json')) {
  console.error('Usage: node scripts/prepare-base-owner-key.ts kms-get-public-key.json reviewed-key-arn reviewed-spki-sha256 signer-id principal-id new-candidate.json');
  process.exitCode = 2;
} else {
  try {
    const file = await open(input, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let response;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > 8192) throw Error('Invalid public key response file');
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw Error('Public key response file changed during read');
      response = buffer.subarray(0, offset);
    } finally {
      await file.close();
    }
    const candidate = prepareBaseOwnerKeyCandidate(response, { keyArn, publicKeySha256, signerId, principalId });
    await writeFile(output, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Wrote the unapproved owner key candidate.');
  } catch {
    console.error('No owner key candidate written. Verify the public KMS response, reviewed pins, and unused output path.');
    process.exitCode = 1;
  }
}
