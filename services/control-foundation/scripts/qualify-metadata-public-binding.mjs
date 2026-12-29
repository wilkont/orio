import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { collectMetadataGatewayReadback, savePrivateCapture, scopedMetadataAwsInvoker } from './collect-metadata-gateway-readback.mjs';
import { readEvidence, verifyMetadataReleaseBinding } from './verify-metadata-release-binding.mjs';
import { verifyPublicMetadata } from './verify-public-metadata.mjs';

export async function qualifyMetadataPublicBinding({
  apiId, roleId, readerGroup, packageSha256, buildBytes, buildSha256, lambdaBytes, lambdaSha256,
  baselineBytes, baselineSha256,
}, invoke, publicOptions) {
  const bindingInputs = { apiId, readerGroup, packageSha256, buildBytes, buildSha256, lambdaBytes, lambdaSha256 };
  const observe = () => {
    const startedAt = new Date().toISOString();
    const capture = collectMetadataGatewayReadback(apiId, roleId, invoke, packageSha256);
    const { gatewayCaptureSha256, ...binding } = verifyMetadataReleaseBinding({
      ...bindingInputs, gatewayBytes: capture.bytes, gatewaySha256: capture.sha256,
    });
    return { binding, gateway: JSON.parse(capture.bytes.toString('utf8')),
      capture: { startedAt, completedAt: new Date().toISOString(), captureSha256: gatewayCaptureSha256,
        captureBase64: capture.bytes.toString('base64') } };
  };

  const before = observe();
  const publicProbeStartedAt = new Date().toISOString();
  const publicReadback = await verifyPublicMetadata(baselineBytes, baselineSha256, publicOptions);
  const after = observe();
  const times = [before.capture.startedAt, before.capture.completedAt, publicProbeStartedAt,
    publicReadback.checkedAt, after.capture.startedAt, after.capture.completedAt];

  if (publicReadback.endpoint !== before.binding.apiEndpoint
    || !isDeepStrictEqual(before.binding, after.binding)
    || !isDeepStrictEqual(before.gateway, after.gateway)
    || times.some((time, index) => index > 0 && times[index - 1] > time)) {
    throw new Error('The public metadata probe was not bracketed by the matching Gateway deployment and Lambda revision.');
  }
  return {
    schema: 'orio.metadata_public_binding.v1',
    collectionMode: 'in_process',
    binding: before.binding,
    gatewayBefore: before.capture,
    gatewayAfter: after.capture,
    publicProbeStartedAt,
    publicReadback,
    effectiveDatabaseGrantsVerified: false,
    financialExecutionEnabled: false,
    deploymentAuthorized: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const [profile, apiId, roleId, readerGroup, packageSha256, buildPath, buildSha256,
      lambdaPath, lambdaSha256, baselinePath, baselineSha256, output] = args;
    if (args.length !== 12 || !output.endsWith('.json')) throw new Error('Expected a new private JSON receipt path.');
    const result = await qualifyMetadataPublicBinding({
      apiId, roleId, readerGroup, packageSha256, buildBytes: readEvidence(buildPath), buildSha256,
      lambdaBytes: readEvidence(lambdaPath), lambdaSha256, baselineBytes: readEvidence(baselinePath), baselineSha256,
    }, scopedMetadataAwsInvoker(profile));
    const receipt = { ...result, collectionMode: 'scoped_aws_cli_and_public_https' };
    const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
    savePrivateCapture(output, bytes);
    console.log(JSON.stringify({ receiptSha256: createHash('sha256').update(bytes).digest('hex'),
      independentReviewRequired: true, deploymentAuthorized: false }));
  } catch {
    console.error('Public metadata binding refused. Verify the scoped session, pinned inputs, observations and private output path.');
    process.exitCode = 1;
  }
}
