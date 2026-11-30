import { createHash } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';

const account='720232346199',region='us-east-1';
export const baseLedgerExecutionIdentities = {
 writer:{role:'orio-base-ledger-runtime',function:'orio-base-ledger-prod',login:'orio_base_ledger_worker'},
 installer:{role:'orio-base-ledger-install-runtime',function:'orio-base-ledger-install',login:'orio_base_ledger_install_worker'},
} as const;
type Identity=keyof typeof baseLedgerExecutionIdentities;
const eni=['ec2:CreateNetworkInterface','ec2:DescribeNetworkInterfaces','ec2:DescribeSubnets',
 'ec2:DeleteNetworkInterface','ec2:AssignPrivateIpAddresses','ec2:UnassignPrivateIpAddresses'];
const blocked=['iam:*','kms:Sign','kms:CreateGrant','lambda:*','rds:*','s3:*','secretsmanager:*','sts:AssumeRole*'];
const exact=(o:Record<string,unknown>,keys:readonly string[])=>Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
function canonical(value:unknown):unknown {
 if(Array.isArray(value))return value.map(canonical).sort((a,b)=>{
  const aa=JSON.stringify(a),bb=JSON.stringify(b);return aa<bb?-1:aa>bb?1:0;
 });
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)
  .map(([k,v])=>[k,canonical(v)]));
 return value;
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const dbResource=/^db-[A-Z0-9]{8,64}(?![\s\S])/;
const sha=/^[a-f0-9]{64}(?![\s\S])/;

/** Candidate documents only. No AWS call, policy grant or role creation. */
export function baseLedgerRolePolicy(identity:Identity,resourceId:string){
 if(!Object.hasOwn(baseLedgerExecutionIdentities,identity)||typeof resourceId!=='string'||!dbResource.test(resourceId))
  throw Error('Exact Base ledger role and physical RDS resource required');
 const role=baseLedgerExecutionIdentities[identity];
 const functionArn=`arn:aws:lambda:${region}:${account}:function:${role.function}`;
 const dbUserArn=`arn:aws:rds-db:${region}:${account}:dbuser:${resourceId}/${role.login}`;
 const logStreamArn=`arn:aws:logs:${region}:${account}:log-group:/aws/lambda/${role.function}:log-stream:*`;
 return {roleArn:`arn:aws:iam::${account}:role/${role.role}`,functionArn,dbUserArn,
  trust:{Version:'2012-10-17',Statement:[{Effect:'Allow',Principal:{Service:'lambda.amazonaws.com'},Action:'sts:AssumeRole'}]},
  permissions:{Version:'2012-10-17',Statement:[
   {Sid:'ConnectOnlyExactDatabaseLogin',Effect:'Allow',Action:'rds-db:connect',Resource:dbUserArn},
   {Sid:'WriteOnlyExactPrecreatedLogGroup',Effect:'Allow',Action:['logs:CreateLogStream','logs:PutLogEvents'],Resource:logStreamArn},
   {Sid:'LambdaVpcServiceRequired',Effect:'Allow',Action:[...eni],Resource:'*'},
   {Sid:'DenyVpcNetworkApisFromFunctionCode',Effect:'Deny',Action:[...eni],Resource:'*',Condition:{ArnEquals:{'lambda:SourceFunctionArn':functionArn}}},
   {Sid:'DenySensitiveControlPlane',Effect:'Deny',Action:[...blocked],Resource:'*'},
  ]}};
}

/** Match independently authenticated IAM inventory bytes, not asserted
 * simulator status. This is a bounded identity and role-attachment audit. */
export function verifyBaseLedgerRoleInventory(input:{
 identity:Identity;databaseResourceId:string;expectedEvidenceDigest:string;bytes:Buffer;now?:number;
}){
 const now=input.now??Date.now();
 if(!Number.isSafeInteger(now)||now<0||!Buffer.isBuffer(input.bytes)||input.bytes.length===0||
  input.bytes.length>262144||!sha.test(input.expectedEvidenceDigest)||
  createHash('sha256').update(input.bytes).digest('hex')!==input.expectedEvidenceDigest)
  throw Error('IAM inventory is not the independently pinned document');
 const root=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.bytes)));
 if(!exact(root,['observedAt','accountId','role','attachedPolicies','inlinePolicies','roleConsumers'])||
    root.accountId!==account||typeof root.observedAt!=='number'||!Number.isSafeInteger(root.observedAt)||
    root.observedAt<0||root.observedAt>now||now-root.observedAt>300_000)
  throw Error('IAM inventory identity or time did not verify');
 const expected=baseLedgerRolePolicy(input.identity,input.databaseResourceId);
 const role=chainObject(root.role);
 if(!exact(role,['arn','trust','permissionsBoundary'])||role.arn!==expected.roleArn||role.permissionsBoundary!==null||
   digest(role.trust)!==digest(expected.trust)||
   !Array.isArray(root.attachedPolicies)||root.attachedPolicies.length!==0||
   !Array.isArray(root.inlinePolicies)||root.inlinePolicies.length!==1||
   !Array.isArray(root.roleConsumers)||root.roleConsumers.length!==1||root.roleConsumers[0]!==expected.functionArn)
   throw Error('IAM role trust, policy attachments or function use exceed the exact scope');
 const inline=chainObject(root.inlinePolicies[0]);
 if(!exact(inline,['name','document'])||inline.name!=='OrioBaseLedgerExactRuntime'||
    digest(inline.document)!==digest(expected.permissions))throw Error('IAM inline permissions differ from the reviewed exact scope');
 return {status:'EXACT_BASE_LEDGER_IDENTITY_POLICY_MATCHED' as const,identity:input.identity,
  roleArn:expected.roleArn,dbUserArn:expected.dbUserArn,observedAt:root.observedAt,
  evidenceDigest:input.expectedEvidenceDigest,policyDigest:digest(expected.permissions),livePermissionVerificationRequired:true,
  financialExecutionEnabled:false,roleChanged:false};
}
