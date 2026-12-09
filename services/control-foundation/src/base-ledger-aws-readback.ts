import { chainObject } from './chain-evidence.ts';
import { pausedBaseLedgerEnvironmentKeys, verifyPausedBaseLedgerTarget, verifyRunningBaseLedgerTarget } from './base-ledger-admission.ts';
import { baseLedgerExecutionIdentities } from './base-ledger-policy.ts';

const account = '720232346199';
const region = 'us-east-1';
const writer = baseLedgerExecutionIdentities.writer;
const writerArn = `arn:aws:lambda:${region}:${account}:function:${writer.function}`;
const variableProjection = pausedBaseLedgerEnvironmentKeys.map(key => `${key}:Environment.Variables.${key}`).join(',');
type AwsRead = (...args: string[]) => unknown;
type WriterTarget = {functionVersionArn:string;databaseResourceId:string;databaseHost:string;
 codeSha256Base64:string;authorizationId:string};

/** Collect metadata only. The signed installer independently checks these bytes and the release permit. */
export function collectPausedBaseLedgerAwsReadback(aws: AwsRead,input:WriterTarget,clock=Date.now){
 return collectBaseLedgerAwsReadback(aws,input,verifyPausedBaseLedgerTarget,clock);
}

export function collectRunningBaseLedgerAwsReadback(aws:AwsRead,input:WriterTarget,clock=Date.now){
 return collectBaseLedgerAwsReadback(aws,input,verifyRunningBaseLedgerTarget,clock);
}

function collectBaseLedgerAwsReadback(aws:AwsRead,input:WriterTarget,verify:typeof verifyPausedBaseLedgerTarget,clock:()=>number){
 const version = input.functionVersionArn.slice(writerArn.length + 1);
 const scope = {...input, databaseArn:`arn:aws:rds:${region}:${account}:db:${writer.function}`,
  databaseName:'orio_base_ledger',databaseLogin:writer.login,executionRoleArn:`arn:aws:iam::${account}:role/${writer.role}`};
 if(input.functionVersionArn!==`${writerArn}:${version}`||!/^[1-9][0-9]{0,11}(?![\s\S])/.test(version)||
  !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(input.databaseResourceId)||
  !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(input.databaseHost)||
  !/^[A-Za-z0-9+/]{43}=(?![\s\S])/.test(input.codeSha256Base64)||
  Buffer.from(input.codeSha256Base64,'base64').toString('base64')!==input.codeSha256Base64||
  !/^[a-f0-9]{64}(?![\s\S])/.test(input.authorizationId)||input.authorizationId==='0'.repeat(64))
  throw Error('Expected the independently pinned Base ledger target');

 const observedAt = clock();
 const identity = chainObject(aws('sts','get-caller-identity','--query','{Account:Account}'));
 if(identity.Account!==account)throw Error('Unexpected AWS account');
 const rds = aws('rds','describe-db-instances','--db-instance-identifier',writer.function,'--query',
  '{DBInstances:DBInstances[].{DBInstanceArn:DBInstanceArn,DbiResourceId:DbiResourceId,Engine:Engine,DBInstanceStatus:DBInstanceStatus,DBName:DBName,PubliclyAccessible:PubliclyAccessible,StorageEncrypted:StorageEncrypted,IAMDatabaseAuthenticationEnabled:IAMDatabaseAuthenticationEnabled,Endpoint:{Address:Endpoint.Address,Port:Endpoint.Port},DBSubnetGroup:{VpcId:DBSubnetGroup.VpcId}}}');
 const fn = chainObject(aws('lambda','get-function-configuration','--function-name',writerArn,'--qualifier',version,'--query',
  '{FunctionArn:FunctionArn,CodeSha256:CodeSha256,Role:Role,State:State,LastUpdateStatus:LastUpdateStatus,Version:Version,'+
  'Runtime:Runtime,Handler:Handler,VpcConfig:{VpcId:VpcConfig.VpcId,SubnetIds:VpcConfig.SubnetIds,SecurityGroupIds:VpcConfig.SecurityGroupIds},'+
  `EnvironmentKeys:keys(Environment.Variables),Environment:{Variables:{${variableProjection}}}}`));
 const {EnvironmentKeys,Version,Runtime,Handler,...configuration} = fn;
 if(Version!==version||Runtime!=='nodejs24.x'||Handler!=='src/base-ledger-writer-lambda-entry.handler'||
  !Array.isArray(EnvironmentKeys)||EnvironmentKeys.length!==pausedBaseLedgerEnvironmentKeys.length||
  !pausedBaseLedgerEnvironmentKeys.every(key=>EnvironmentKeys.includes(key)))
  throw Error('Unexpected writer version or environment key set');
 const concurrency = aws('lambda','get-function-concurrency','--function-name',writerArn,'--query',
  '{ReservedConcurrentExecutions:ReservedConcurrentExecutions}');
 const evidence = {observedAt,identity,rds,function:configuration,concurrency};
 verify(scope,evidence,clock());
 return evidence;
}
