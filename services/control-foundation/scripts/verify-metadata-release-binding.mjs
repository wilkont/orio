import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { metadataGatewayCapturePlan, verifyMetadataGatewayReadback } from './verify-metadata-gateway-readback.mjs';
import { verifyMetadataLambdaReadback } from './verify-metadata-lambda-readback.mjs';

export function verifyMetadataReleaseBinding({ apiId, readerGroup, packageSha256, buildBytes, buildSha256,
  gatewayBytes, gatewaySha256, lambdaBytes, lambdaSha256 }) {
  if (typeof packageSha256 !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(packageSha256)) {
    throw new Error('Pass the independently approved metadata ZIP SHA-256.');
  }
  if (!Buffer.isBuffer(buildBytes) || buildBytes.length > metadataGatewayCapturePlan.maxBytes
    || createHash('sha256').update(buildBytes).digest('hex') !== buildSha256) {
    throw new Error('Build receipt differs from its independently recorded SHA-256.');
  }
  const build = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buildBytes));
  const gateway = verifyMetadataGatewayReadback(apiId, gatewayBytes, gatewaySha256, packageSha256);
  const lambda = verifyMetadataLambdaReadback(build, packageSha256, readerGroup, lambdaBytes, lambdaSha256);
  if (gateway.schema !== 'orio.metadata_gateway_readback.v3' || lambda.functionArn !== metadataGatewayCapturePlan.functionArn
    || !gateway.functionRevision || gateway.functionRevision !== lambda.functionRevision) {
    throw new Error('Gateway and full Lambda captures identify different function revisions.');
  }
  return {
    schema: 'orio.metadata_release_binding.v1',
    apiEndpoint: gateway.apiEndpoint,
    deploymentId: gateway.deploymentId,
    functionArn: lambda.functionArn,
    functionRevision: lambda.functionRevision,
    packageSha256: lambda.packageSha256,
    buildReceiptSha256: buildSha256,
    gatewayCaptureSha256: gateway.captureSha256,
    lambdaCaptureSha256: lambda.captureSha256,
    matchedDeployedGetPaths: gateway.matchedDeployedGetPaths,
    reservedConcurrentExecutions: lambda.reservedConcurrentExecutions,
    historicalObservation: true,
    effectiveDatabaseGrantsVerified: false,
    financialExecutionEnabled: false,
    deploymentAuthorized: false,
  };
}

function readEvidence(path) {
  const { maxBytes } = metadataGatewayCapturePlan;
  const file = statSync(path);
  if (!file.isFile() || file.size > maxBytes) throw new Error('Expected bounded local JSON evidence.');
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) throw new Error('Local evidence exceeds its size bound.');
  return bytes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 9) {
      throw new Error('Pass API ID, reader group and ZIP SHA-256, then the build receipt, Gateway capture and Lambda capture with their SHA-256 pins.');
    }
    const [apiId, readerGroup, packageSha256, buildPath, buildSha256, gatewayPath, gatewaySha256, lambdaPath, lambdaSha256] = args;
    const result = verifyMetadataReleaseBinding({ apiId, readerGroup, packageSha256, buildBytes: readEvidence(buildPath), buildSha256,
      gatewayBytes: readEvidence(gatewayPath), gatewaySha256, lambdaBytes: readEvidence(lambdaPath), lambdaSha256 });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Expected valid JSON evidence.'
      : error.code ? 'Could not read local metadata evidence.' : error.message);
    process.exitCode = 1;
  }
}
