import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { metadataGatewayCapturePlan, verifyMetadataGatewayReadback } from './verify-metadata-gateway-readback.mjs';
import { verifyMetadataLambdaReadback } from './verify-metadata-lambda-readback.mjs';

export function verifyMetadataReleaseBinding({ apiId, readerGroup, packageSha256, build,
  gatewayBytes, gatewaySha256, lambdaBytes, lambdaSha256 }) {
  const gateway = verifyMetadataGatewayReadback(apiId, gatewayBytes, gatewaySha256, packageSha256);
  const lambda = verifyMetadataLambdaReadback(build, packageSha256, readerGroup, lambdaBytes, lambdaSha256);
  if (gateway.functionRevision !== lambda.functionRevision) {
    throw new Error('Gateway and full Lambda captures identify different function revisions.');
  }
  return {
    schema: 'orio.metadata_release_binding.v1',
    apiEndpoint: gateway.apiEndpoint,
    deploymentId: gateway.deploymentId,
    functionArn: lambda.functionArn,
    functionRevision: lambda.functionRevision,
    packageSha256: lambda.packageSha256,
    gatewayCaptureSha256: gateway.captureSha256,
    lambdaCaptureSha256: lambda.captureSha256,
    matchedDeployedGetPaths: gateway.matchedDeployedGetPaths,
    reservedConcurrentExecutions: lambda.reservedConcurrentExecutions,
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
    if (args.length !== 8) {
      throw new Error('Pass API ID, reader group, ZIP SHA-256, build receipt, Gateway capture and SHA-256, and Lambda capture and SHA-256.');
    }
    const [apiId, readerGroup, packageSha256, buildPath, gatewayPath, gatewaySha256, lambdaPath, lambdaSha256] = args;
    const build = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readEvidence(buildPath)));
    const result = verifyMetadataReleaseBinding({ apiId, readerGroup, packageSha256, build,
      gatewayBytes: readEvidence(gatewayPath), gatewaySha256, lambdaBytes: readEvidence(lambdaPath), lambdaSha256 });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Expected valid JSON evidence.'
      : error.code ? 'Could not read local metadata evidence.' : error.message);
    process.exitCode = 1;
  }
}
