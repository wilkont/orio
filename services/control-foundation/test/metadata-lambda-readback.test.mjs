import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import template from '../../../infrastructure/aws/metadata-private-lambda.json' with { type: 'json' };
import { verifyMetadataLambdaReadback } from '../scripts/verify-metadata-lambda-readback.mjs';

const account = '720232346199';
const region = 'us-east-1';
const readerGroup = 'sg-0123456789abcdef0';
const sha256 = 'a'.repeat(64);
const fn = template.Resources.MetadataFunction.Properties;
const receipt = {
  kind: 'ORIO_METADATA_LAMBDA_BUILD',
  sha256,
  codeSha256Base64: Buffer.from(sha256, 'hex').toString('base64'),
  bytes: 100,
  runtime: fn.Runtime,
  handler: fn.Handler,
  databaseAuthority: 'THREE_REGISTRY_TABLES_ONLY',
  financialExecutionEnabled: false,
};

function observation() {
  return {
    Configuration: {
      FunctionArn: `arn:aws:lambda:${region}:${account}:function:${fn.FunctionName}`,
      FunctionName: fn.FunctionName,
      RevisionId: 'fixture-revision',
      Version: '$LATEST',
      LastUpdateStatus: 'Successful',
      State: 'Active',
      CodeSha256: receipt.codeSha256Base64,
      CodeSize: receipt.bytes,
      PackageType: 'Zip',
      Runtime: fn.Runtime,
      Handler: fn.Handler,
      Role: `arn:aws:iam::${account}:role/${template.Resources.MetadataRole.Properties.RoleName}`,
      MemorySize: fn.MemorySize,
      Timeout: fn.Timeout,
      Architectures: [...fn.Architectures],
      Environment: structuredClone(fn.Environment),
      VpcConfig: {
        VpcId: template.Resources.ReaderSecurityGroup.Properties.VpcId,
        SecurityGroupIds: [readerGroup],
        SubnetIds: [...fn.VpcConfig.SubnetIds].reverse(),
        Ipv6AllowedForDualStack: false,
      },
    },
    Concurrency: { ReservedConcurrentExecutions: fn.ReservedConcurrentExecutions },
  };
}

function verify(capture, build = receipt, packagePin = sha256, capturePin) {
  const bytes = Buffer.from(JSON.stringify(capture));
  return verifyMetadataLambdaReadback(build, packagePin, readerGroup, bytes,
    capturePin ?? createHash('sha256').update(bytes).digest('hex'));
}

test('correlates the exact package and reviewed configuration without printing runtime values', () => {
  const result = verify(observation());
  assert.equal(result.packageSha256, sha256);
  assert.equal(result.functionRevision, 'fixture-revision');
  assert.equal(result.reservedConcurrentExecutions, 2);
  assert.equal(result.financialExecutionEnabled, false);
  assert.equal(result.deploymentAuthorized, false);
  assert.doesNotMatch(JSON.stringify(result), /ORIO_DATABASE|rds\.amazonaws|orio_protocol_reader|subnet-/);
});

test('rejects a changed capture and unapproved or inconsistent package evidence', () => {
  assert.throws(() => verify(observation(), receipt, sha256, 'b'.repeat(64)), /AWS capture differs/);
  assert.throws(() => verify(observation(), receipt, 'b'.repeat(64)), /approved read-only metadata package/);
  assert.throws(() => verify(observation(), { ...receipt, financialExecutionEnabled: true }), /approved read-only metadata package/);
  assert.throws(() => verify(observation(), { ...receipt, codeSha256Base64: 'fixture' }), /representations differ/);
});

test('rejects independently re-pinned drift in the function, package and execution boundary', () => {
  for (const [edit, error] of [
    [r => { r.Code = { Location: 'https://example.invalid/temporary-archive' }; }, /projected Lambda/],
    [r => { r.Configuration.FunctionArn += ':1'; }, /exact active metadata function/],
    [r => { r.Configuration.LastUpdateStatus = 'InProgress'; }, /exact active metadata function/],
    [r => { r.Configuration.CodeSha256 = 'fixture'; }, /code does not match/],
    [r => { r.Configuration.CodeSize++; }, /code does not match/],
    [r => { r.Configuration.Role += '-unreviewed'; }, /execution configuration differs/],
    [r => { r.Configuration.Environment.Variables.EXTRA = 'fixture'; }, /execution configuration differs/],
    [r => { r.Configuration.Layers = [{ Arn: 'fixture' }]; }, /execution configuration differs/],
    [r => { r.Configuration.KMSKeyArn = 'fixture-custom-key'; }, /execution configuration differs/],
    [r => { r.Configuration.VpcConfig.SecurityGroupIds.push('sg-fedcba9876543210a'); }, /private placement differs/],
    [r => { r.Configuration.VpcConfig.SubnetIds[0] = r.Configuration.VpcConfig.SubnetIds[1]; }, /private placement differs/],
    [r => { r.Configuration.VpcConfig.Ipv6AllowedForDualStack = true; }, /private placement differs/],
    [r => { r.Concurrency = {}; }, /reserved concurrency differs/],
    [r => { r.Concurrency.ReservedConcurrentExecutions = 3; }, /reserved concurrency differs/],
  ]) {
    const capture = observation();
    edit(capture);
    assert.throws(() => verify(capture), error);
  }
});
