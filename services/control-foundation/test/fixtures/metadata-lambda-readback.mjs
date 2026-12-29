import template from '../../../../infrastructure/aws/metadata-private-lambda.json' with { type: 'json' };

const account = '720232346199';
const region = 'us-east-1';
export const readerGroup = 'sg-0123456789abcdef0';
export const sha256 = 'a'.repeat(64);
const fn = template.Resources.MetadataFunction.Properties;
export const receipt = {
  kind: 'ORIO_METADATA_LAMBDA_BUILD',
  sha256,
  codeSha256Base64: Buffer.from(sha256, 'hex').toString('base64'),
  bytes: 100,
  runtime: fn.Runtime,
  handler: fn.Handler,
  databaseAuthority: 'THREE_REGISTRY_TABLES_ONLY',
  financialExecutionEnabled: false,
};

export function observation() {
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
