import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { prepareBaseOwnerKeyCandidate } from '../src/base-release-owner-key.ts';
import { evaluateRelease, gates, prepareReleaseSigningRequests } from '../src/release.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const der = publicKey.export({ format: 'der', type: 'spki' });
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const expected = {
  keyArn: 'arn:aws:kms:us-east-1:720232346199:key/aaaaaaaa-0000-0000-0000-000000000000',
  publicKeySha256: digest(der), signerId: 'owner', principalId: 'orio-inc-owner',
};
const response = {
  KeyId: expected.keyArn, PublicKey: der.toString('base64'), KeySpec: 'ECC_NIST_EDWARDS25519',
  KeyUsage: 'SIGN_VERIFY', SigningAlgorithms: ['ED25519_SHA_512', 'ED25519_PH_SHA_512'],
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test('the public candidate yields a key that verifies the five exact release messages', () => {
  const candidate = prepareBaseOwnerKeyCandidate(encode(response), expected);
  assert.equal(candidate.trustEnrolled, false);
  assert.equal(candidate.messageType, 'RAW');
  const registry = [candidate.proposedSigner];
  const registryBytes = encode(registry);
  const deployment = {
    mode: 'public-live', chainId: '8453', projectId: 'orio-spc-3-prod',
    releaseDigest: 'a'.repeat(64), contractSetDigest: 'b'.repeat(64),
  };
  const evidence = Object.fromEntries(gates.map(gate => [gate, Buffer.from(gate)]));
  const { requests } = prepareReleaseSigningRequests(deployment, evidence, registryBytes, digest(registryBytes), 'owner', 100, 200);
  const approvals = requests.map(({ approval, signingBytesBase64 }) => ({
    ...approval, signature: sign(null, Buffer.from(signingBytesBase64, 'base64'), privateKey).toString('base64'),
  }));
  assert.equal(evaluateRelease(deployment, approvals, candidate, 101, evidence).financialEnabled, false);
  assert.equal(evaluateRelease(deployment, approvals, registry, 101, evidence).financialEnabled, true);
});

test('wrong identity, public bytes, formats and prehashed-only signers fail closed', () => {
  for (const change of [
    { KeyId: expected.keyArn.replace('us-east-1', 'us-east-2') },
    { KeySpec: 'ECC_SECG_P256K1' },
    { CustomerMasterKeySpec: 'ECC_SECG_P256K1' },
    { KeyUsage: 'ENCRYPT_DECRYPT' },
    { SigningAlgorithms: ['ED25519_PH_SHA_512'] },
    { PublicKey: response.PublicKey + '\n' },
    { PublicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64') },
  ]) assert.throws(() => prepareBaseOwnerKeyCandidate(encode({ ...response, ...change }), expected));
  const otherArn = expected.keyArn.replace('720232346199', '710096437887');
  assert.throws(() => prepareBaseOwnerKeyCandidate(encode({ ...response, KeyId: otherArn }), { ...expected, keyArn: otherArn }));
  assert.throws(() => prepareBaseOwnerKeyCandidate(encode(response), { ...expected, principalId: 'owner\n' }));
  const invalidDer = Buffer.from(der);
  invalidDer[8] = 0x6e;
  assert.throws(() => prepareBaseOwnerKeyCandidate(encode({ ...response, PublicKey: invalidDer.toString('base64') }), {
    ...expected, publicKeySha256: digest(invalidDer),
  }));
});
