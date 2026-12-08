import { createHash, createPublicKey } from 'node:crypto';
import { gates, type TrustedSigner } from './release.ts';

const ownerKeyArn = /^arn:aws:kms:us-east-1:720232346199:key\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
const identifier = /^[A-Za-z0-9:_-]{1,100}(?![\s\S])/;
const keySpec = 'ECC_NIST_EDWARDS25519';
const algorithm = 'ED25519_SHA_512';

/** Convert public KMS metadata into a draft for owner review. Trust enrollment is separate. */
export function prepareBaseOwnerKeyCandidate(responseBytes: Buffer, expected: {
  keyArn: string; publicKeySha256: string; signerId: string; principalId: string;
}) {
  if (responseBytes.length === 0 || responseBytes.length > 8192 ||
      !ownerKeyArn.test(expected.keyArn) || !/^[0-9a-f]{64}(?![\s\S])/.test(expected.publicKeySha256) ||
      !identifier.test(expected.signerId) || !identifier.test(expected.principalId)) {
    throw Error('Supply an exact ORIO KMS key ARN, independently verified SPKI digest and owner identifiers');
  }

  const response: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(responseBytes));
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw Error('Invalid KMS public key response');
  const metadata = response as Record<string, unknown>;
  if (metadata.KeyId !== expected.keyArn || metadata.KeySpec !== keySpec || metadata.KeyUsage !== 'SIGN_VERIFY' ||
      (metadata.CustomerMasterKeySpec !== undefined && metadata.CustomerMasterKeySpec !== keySpec) ||
      !Array.isArray(metadata.SigningAlgorithms) || !metadata.SigningAlgorithms.includes(algorithm) ||
      typeof metadata.PublicKey !== 'string') {
    throw Error('KMS public key metadata does not match the reviewed Ed25519 owner key');
  }

  const der = Buffer.from(metadata.PublicKey, 'base64');
  if (der.length !== 44 || der.toString('base64') !== metadata.PublicKey ||
      createHash('sha256').update(der).digest('hex') !== expected.publicKeySha256) {
    throw Error('KMS public key does not match the pinned SPKI bytes');
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
    throw Error('Owner key must use canonical Ed25519 SPKI');
  }

  const proposedSigner: TrustedSigner = {
    id: expected.signerId, principalId: expected.principalId, roles: [...gates],
    publicKeyPem: key.export({ format: 'pem', type: 'spki' }).toString(), revoked: false,
  };
  return {
    status: 'UNAPPROVED_BASE_OWNER_KEY_CANDIDATE', keyArn: expected.keyArn, publicKeySha256: expected.publicKeySha256,
    signingAlgorithm: algorithm, messageType: 'RAW', proposedSigner, trustEnrolled: false,
  } as const;
}
