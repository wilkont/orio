import { createHash, createPublicKey, verify } from 'node:crypto';
import { chainObject } from './chain-evidence.ts';
import { gasDigest } from './gas-policy.ts';
import { verifyBaseActivationApprovalSet } from './base-activation-commitment.ts';
import { verifyBaseLaunchLegal, type BaseLaunchLegalDocuments } from './base-launch-legal.ts';
import { verifyBaseLaunchRecovery, type BaseRecoveryDocuments } from './base-launch-recovery.ts';
import { verifyActivatedBaseDeployment } from './base-settlement-observer.ts';
import type { ActivatedBaseEvidenceInput, BaseSettlementReader } from './base-settlement-observer.ts';
import type { Deployment } from './release.ts';
import { initialMonetaryState } from './monetary-engine.ts';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const hex=/^[a-f0-9]{64}(?![\s\S])/;
const word=/^0x[a-f0-9]{64}(?![\s\S])/;
const token=/^[A-Za-z0-9:_-]{1,100}(?![\s\S])/;
const provider=/^[a-z0-9](?:[a-z0-9.-]{0,125}[a-z0-9])?(?![\s\S])/;
const account='720232346199',region='us-east-1',name='orio-base-ledger-prod';
const prefix=`arn:aws:lambda:${region}:${account}:function:${name}:`;
const roleArn=`arn:aws:iam::${account}:role/orio-base-ledger-runtime`;
const oneDay=86_400_000;
const maxDocument=1_048_576;
const exact=(o:Record<string,unknown>,keys:readonly string[])=>Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const text=(v:unknown,re:RegExp):v is string=>typeof v==='string'&&re.exec(v)?.[0]===v;
function json(bytes:Buffer){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maxDocument)throw Error('Invalid evidence document');
 return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
}

export interface BaseLedgerAdmission {
 schemaVersion:1; purpose:'BASE_LEDGER_INSTALL'; chainId:'8453'; projectId:string; releaseDigest:string;
 contractSetDigest:string; activationArchiveSha256:string; finalizedActivationDigest:string; approvalSetDigest:string;
 writerTrustDigest:string; authorizationId:string; signerId:string; issuedAt:number; expiresAt:number;
 databaseArn:string; databaseResourceId:string; databaseHost:string; databaseName:string; databaseLogin:string;
 functionVersionArn:string; executionRoleArn:string; codeSha256Base64:string; providers:[string,string];
}
export type PausedBaseLedgerTarget = Pick<BaseLedgerAdmission, 'authorizationId' | 'databaseArn' | 'databaseResourceId' |
 'databaseHost' | 'databaseName' | 'databaseLogin' | 'functionVersionArn' | 'executionRoleArn' | 'codeSha256Base64'>;
export const pausedBaseLedgerEnvironmentKeys = ['ORIO_LEDGER_MODE','ORIO_DATABASE_HOST','ORIO_DATABASE_NAME',
 'ORIO_DATABASE_USER','ORIO_LEDGER_INSTALL_AUTHORIZATION_ID'] as const;
const keys=['schemaVersion','purpose','chainId','projectId','releaseDigest','contractSetDigest','activationArchiveSha256',
 'finalizedActivationDigest','approvalSetDigest','writerTrustDigest','authorizationId','signerId','issuedAt','expiresAt',
 'databaseArn','databaseResourceId','databaseHost','databaseName','databaseLogin','functionVersionArn','executionRoleArn','codeSha256Base64','providers'] as const;

/** Fixed signing bytes for a limited installation, not a grant to execute finance or deploy code. */
export function baseLedgerAdmissionBytes(p:BaseLedgerAdmission):Buffer {
 return Buffer.from(JSON.stringify(['ORIO-BASE-LEDGER-INSTALL/v1',...keys.map(k=>p[k])]));
}
function parsePermit(input:unknown,now:number){
 const envelope=chainObject(input),p=chainObject(envelope.payload);
 if(!exact(envelope,['payload','signature'])||!exact(p,keys)||p.schemaVersion!==1||p.purpose!=='BASE_LEDGER_INSTALL'||p.chainId!=='8453'||
    !text(p.projectId,/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)||![p.releaseDigest,p.contractSetDigest,p.activationArchiveSha256,
      p.finalizedActivationDigest,p.writerTrustDigest,p.authorizationId].every(x=>text(x,hex)&&x!=='0'.repeat(64))||
    !text(p.approvalSetDigest,word)||p.approvalSetDigest==='0x'+'0'.repeat(64)||!text(p.signerId,token)||
    typeof p.issuedAt!=='number'||typeof p.expiresAt!=='number'||!Number.isSafeInteger(p.issuedAt)||!Number.isSafeInteger(p.expiresAt)||
    p.issuedAt<0||p.issuedAt>now||p.expiresAt<=now||p.expiresAt-p.issuedAt>oneDay||
    p.databaseArn!==`arn:aws:rds:${region}:${account}:db:${name}`||
    !text(p.databaseResourceId,/^db-[A-Z0-9]{8,64}$/)||
    !text(p.databaseHost,/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/)||
    p.databaseName!=='orio_base_ledger'||p.databaseLogin!=='orio_base_ledger_worker'||
    typeof p.functionVersionArn!=='string'||!p.functionVersionArn.startsWith(prefix)||
    !/^[1-9][0-9]{0,11}$/.test(p.functionVersionArn.slice(prefix.length))||
    p.executionRoleArn!==roleArn||
    !text(p.codeSha256Base64,/^[A-Za-z0-9+/]{43}=$/)||
    Buffer.from(p.codeSha256Base64,'base64').toString('base64')!==p.codeSha256Base64||
    !Array.isArray(p.providers)||p.providers.length!==2||!p.providers.every(x=>text(x,provider))||p.providers[0]===p.providers[1]||
    !text(envelope.signature,/^[A-Za-z0-9+/]{86}==$/))throw Error('Invalid or expired Base ledger installation permit');
 const signature=Buffer.from(envelope.signature,'base64');
 if(signature.length!==64||signature.toString('base64')!==envelope.signature)throw Error('Noncanonical Base ledger permit signature');
 return {permit:structuredClone(p) as unknown as BaseLedgerAdmission,signature};
}

/** Prepare the exact production trust scope after dual-source finalized evidence validation.
 * Does not grant AWS/database access, consume the authorization, or write any journals. */
export async function verifyBaseLedgerAdmission(input:{
 permit:unknown;writerTrustBytes:Buffer;expectedWriterTrustDigest:string;
 deployment:Deployment;approvals:unknown;gateEvidence:unknown;launchTrustBytes:Buffer;expectedLaunchTrustDigest:string;
 legalDocuments:BaseLaunchLegalDocuments;recoveryDocuments:BaseRecoveryDocuments;
 activationArchiveBytes:Buffer;runtimeManifest:Buffer;first:BaseSettlementReader;second:BaseSettlementReader;clock?:()=>number;
}){
 const clock=input.clock??Date.now,now=clock();
 if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid admission clock');
 const {permit,signature}=parsePermit(input.permit,now);
 if(permit.writerTrustDigest!==input.expectedWriterTrustDigest||!Buffer.isBuffer(input.writerTrustBytes)||
    !input.writerTrustBytes.length||input.writerTrustBytes.length>maxDocument||sha(input.writerTrustBytes)!==permit.writerTrustDigest)
  throw Error('Untrusted installation approval registry');
 const parsed:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.writerTrustBytes));
 if(!Array.isArray(parsed)||!parsed.length||parsed.length>100||parsed.some(s=>!s||typeof s!=='object')||
    new Set(parsed.map(s=>s.id)).size!==parsed.length)throw Error('Invalid installation approval registry');
 const signer=parsed.find(s=>s.id===permit.signerId);
 if(!signer||signer.revoked!==false||!text(signer.principalId,token)||!Array.isArray(signer.roles)||!signer.roles.includes('operations')||
    typeof signer.publicKeyPem!=='string'||!signer.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))
  throw Error('No authorized installation approver');
 const key=createPublicKey(signer.publicKeyPem),message=baseLedgerAdmissionBytes(permit);
 if(key.asymmetricKeyType!=='ed25519'||!verify(null,message,key,signature))throw Error('Invalid installation approval signature');
 const {first,second,deployment}=input;
 if(permit.providers[0]!==first.sourceId||permit.providers[1]!==second.sourceId||
    deployment?.chainId!==permit.chainId||deployment.mode!=='public-live'||deployment.projectId!==permit.projectId||
    deployment.releaseDigest!==permit.releaseDigest||deployment.contractSetDigest!==permit.contractSetDigest)
  throw Error('Installation permit release or provider mismatch');
 const archive=json(input.activationArchiveBytes);
 if(!exact(archive,['deployment','contractSetDigest','activation'])||sha(input.activationArchiveBytes)!==permit.activationArchiveSha256||
    archive.contractSetDigest!==permit.contractSetDigest)throw Error('Untrusted activation archive for ledger admission');
 const archivedActivation=chainObject(archive.activation);
 if(archivedActivation.approvalSetDigest!==permit.approvalSetDigest)throw Error('Installation permit activation mismatch');
 const {legal,operations}=chainObject(input.gateEvidence);
 if(!Buffer.isBuffer(legal))throw Error('Installation requires the signed launch legal manifest');
 const legalEvidence=verifyBaseLaunchLegal(deployment,legal,input.legalDocuments);
 if(!Buffer.isBuffer(operations))throw Error('Installation requires the signed launch operations manifest');
 const recoveryEvidence=verifyBaseLaunchRecovery(deployment,operations,input.recoveryDocuments,now);
 if(recoveryEvidence.databaseResourceId!==permit.databaseResourceId)
  throw Error('Installation database differs from the approved restore drill source');
 const observed=await verifyActivatedBaseDeployment({
  deployment:archive.deployment as ActivatedBaseEvidenceInput['deployment'],contractSetDigest:permit.contractSetDigest,
  activation:archivedActivation as unknown as ActivatedBaseEvidenceInput['activation'],runtimeManifest:input.runtimeManifest,
  first,second,nowSeconds:Math.floor(now/1000),
 });
 const {approvalSetDigest,earliestExpiryMs}=verifyBaseActivationApprovalSet({deployment,approvals:input.approvals,
  gateEvidence:input.gateEvidence,trustRegistryBytes:input.launchTrustBytes,expectedTrustDigest:input.expectedLaunchTrustDigest,
  evaluatedAtMs:Number(observed.activation.eventTime)*1000});
 if(approvalSetDigest!==permit.approvalSetDigest||gasDigest(observed.activation)!==permit.finalizedActivationDigest||
    String(Math.floor(earliestExpiryMs/1000))!==observed.activation.expiry||
    permit.issuedAt<Number(observed.activation.eventTime)*1000)throw Error('Finalized launch does not match the exact approved release');
 if(recoveryEvidence.completedAt>Number(observed.activation.eventTime)*1000)
  throw Error('Approved restore drill completed after the finalized launch');
 const finished=clock();
 if(!Number.isSafeInteger(finished)||finished<now||finished>=permit.expiresAt)throw Error('Installation approval expired during verification');
 return {status:'SIGNED_BASE_LEDGER_INSTALLATION_VERIFIED' as const,authorizationId:permit.authorizationId,
  authorizationDigest:sha(Buffer.concat([message,signature])),issuedAt:permit.issuedAt,expiresAt:permit.expiresAt,releaseDigest:permit.releaseDigest,
  contractSetDigest:permit.contractSetDigest,activationDigest:permit.finalizedActivationDigest,
  activationArchiveSha256:permit.activationArchiveSha256,
  legalEvidence,recoveryEvidence,
  configuration:observed.configuration,
  cursor:{blockNumber:observed.activation.blockNumber,logIndex:observed.activation.logIndex,blockHash:observed.activation.blockHash},
  scope:{databaseArn:permit.databaseArn,databaseResourceId:permit.databaseResourceId,databaseHost:permit.databaseHost,
   databaseName:permit.databaseName,databaseLogin:permit.databaseLogin,functionVersionArn:permit.functionVersionArn,
   executionRoleArn:permit.executionRoleArn,
   codeSha256Base64:permit.codeSha256Base64,providers:permit.providers},
  awsReadbackRequired:true,authorizationConsumed:false,financialExecutionEnabled:false,ledgerPosted:false};
}

/** Full byte images consumed by the private writer after installation.
 * The paused AWS install check runs before these bytes are handed to the staging owner. */
export function prepareBaseLedgerWriterEvidence(
 admission:Awaited<ReturnType<typeof verifyBaseLedgerAdmission>>,
 activationArchive:Buffer,runtimeManifest:Buffer,
){
 if(!Buffer.isBuffer(activationArchive)||!activationArchive.length||activationArchive.length>maxDocument||
    sha(activationArchive)!==admission.activationArchiveSha256||!Buffer.isBuffer(runtimeManifest)||
    !runtimeManifest.length||runtimeManifest.length>65_536||sha(runtimeManifest)!==admission.contractSetDigest)
  throw Error('Writer evidence bytes differ from the verified installation admission');
 const [firstProvider,secondProvider]=admission.scope.providers;
 return {authorizationId:admission.authorizationId,activationArchiveBase64:activationArchive.toString('base64'),
  activationArchiveSha256:admission.activationArchiveSha256,runtimeManifestBase64:runtimeManifest.toString('base64'),
  runtimeManifestSha256:admission.contractSetDigest,firstProvider,secondProvider,ledgerPosted:false as const};
}

/** Translate verified evidence into the fixed staging row without touching PostgreSQL.
 * Call only with an in-memory verified admission and an independently pinned readback. */
export function prepareBaseLedgerInstallCommand(admission:Awaited<ReturnType<typeof verifyBaseLedgerAdmission>>,
 bytes:Buffer,expectedReadbackDigest:string,now=Date.now()){
 if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>maxDocument||sha(bytes)!==expectedReadbackDigest)
  throw Error('AWS observation archive changed');
 const pausedTarget=verifyPausedBaseLedgerAwsReadback(admission,json(bytes),now);
 const configuration=structuredClone(admission.configuration);
 const initialState=initialMonetaryState(`erc20:8453:${configuration.master}`,'autonomous:fixed-master',configuration.masterDecimals);
 return {pausedTarget,readbackSha256:expectedReadbackDigest,command:{
   installer:'orio_base_ledger_install_worker',authorizationId:admission.authorizationId,
   authorizationDigest:admission.authorizationDigest,readbackDigest:expectedReadbackDigest, deploymentId:configuration.id,
   contractSetDigest:admission.contractSetDigest,activationDigest:admission.activationDigest,configuration,initialState,
   activationBlock:admission.cursor.blockNumber,activationLog:admission.cursor.logIndex,
   readbackObservedAtMs:pausedTarget.observedAt,issuedAtMs:admission.issuedAt,expiresAtMs:admission.expiresAt,
  },installationAuthorizedByTool:false as const,authorizationConsumed:false as const,financialExecutionEnabled:false as const};
}

/** Inspect freshly collected AWS metadata. This does not prove the IAM policy,
 * TLS login, safe recovery or installation and never accepts raw secrets. */
export function verifyPausedBaseLedgerAwsReadback(
 admission:Awaited<ReturnType<typeof verifyBaseLedgerAdmission>>, evidence:unknown, now=Date.now(),
){
 if(now>=admission.expiresAt)throw Error('Paused AWS readback is stale or the installation permit expired');
 const {observedAt}=verifyPausedBaseLedgerTarget({...admission.scope,authorizationId:admission.authorizationId},evidence,now);
 return {status:'PAUSED_BASE_LEDGER_TARGET_MATCHED' as const,authorizationId:admission.authorizationId,
  authorizationDigest:admission.authorizationDigest,observedAt,policyAuditRequired:true,
  authorizationConsumed:false,financialExecutionEnabled:false,ledgerPosted:false};
}

/** Compare paused AWS metadata with pinned target values without asserting signed admission. */
export function verifyPausedBaseLedgerTarget(expected:PausedBaseLedgerTarget,evidence:unknown,now=Date.now()){
 return verifyBaseLedgerTarget(expected,evidence,0,now);
}

/** Opening evidence requires the exact installed writer running at bounded concurrency. */
export function verifyRunningBaseLedgerTarget(expected:PausedBaseLedgerTarget,evidence:unknown,now=Date.now()){
 return verifyBaseLedgerTarget(expected,evidence,1,now);
}

function verifyBaseLedgerTarget(expected:PausedBaseLedgerTarget,evidence:unknown,expectedConcurrency:0|1,now:number){
 const raw=chainObject(evidence),{observedAt}=raw;
 if(!exact(raw,['observedAt','identity','rds','function','concurrency'])||
    !Number.isSafeInteger(now)||now<0||typeof observedAt!=='number'||!Number.isSafeInteger(observedAt)||
    observedAt<0||observedAt>now||now-observedAt>300_000)
  throw Error('AWS readback is stale or invalid');
 const identity=chainObject(raw.identity),rds=chainObject(raw.rds);
 const fn=chainObject(raw.function),concurrency=chainObject(raw.concurrency);
 const observedInstances=rds.DBInstances;
 if(identity.Account!==account||!Array.isArray(observedInstances)||observedInstances.length!==1)
  throw Error('AWS account or database inspection was not exact');
 const db=chainObject(observedInstances[0]),endpoint=chainObject(db.Endpoint);
 if(db.DBInstanceArn!==expected.databaseArn||db.DbiResourceId!==expected.databaseResourceId||
    db.Engine!=='postgres'||db.DBInstanceStatus!=='available'||db.DBName!==expected.databaseName||
    db.PubliclyAccessible!==false||db.StorageEncrypted!==true||db.IAMDatabaseAuthenticationEnabled!==true||
    endpoint.Address!==expected.databaseHost||endpoint.Port!==5432)
  throw Error('AWS private database properties do not match the signed scope');
 const settings=chainObject(chainObject(fn.Environment).Variables),vpc=chainObject(fn.VpcConfig);
 const dbNetwork=chainObject(db.DBSubnetGroup);
 if(fn.FunctionArn!==expected.functionVersionArn||fn.CodeSha256!==expected.codeSha256Base64||fn.Role!==expected.executionRoleArn||
    fn.State!=='Active'||fn.LastUpdateStatus!=='Successful'||concurrency.ReservedConcurrentExecutions!==expectedConcurrency||
    typeof vpc.VpcId!=='string'||!/^vpc-[a-f0-9]{8,32}$/.test(vpc.VpcId)||dbNetwork.VpcId!==vpc.VpcId||
    !Array.isArray(vpc.SubnetIds)||vpc.SubnetIds.length===0||vpc.SubnetIds.some(x=>!text(x,/^subnet-[a-f0-9]{8,32}$/))||
    !Array.isArray(vpc.SecurityGroupIds)||vpc.SecurityGroupIds.length===0||vpc.SecurityGroupIds.some(x=>!text(x,/^sg-[a-f0-9]{8,32}$/))||
    !exact(settings,pausedBaseLedgerEnvironmentKeys)||settings.ORIO_LEDGER_MODE!=='BASE_LEDGER_PAUSED'||
    settings.ORIO_DATABASE_HOST!==expected.databaseHost||settings.ORIO_DATABASE_NAME!==expected.databaseName||
    settings.ORIO_DATABASE_USER!==expected.databaseLogin||settings.ORIO_LEDGER_INSTALL_AUTHORIZATION_ID!==expected.authorizationId)
  throw Error(expectedConcurrency===0?'AWS private ledger version is not the exact paused worker':'AWS private ledger version is not the exact running worker');
 return {observedAt};
}
