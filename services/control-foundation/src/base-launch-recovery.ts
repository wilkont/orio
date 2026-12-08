import {createHash} from 'node:crypto';
import {chainObject} from './chain-evidence.ts';
import type {Deployment} from './release.ts';

export const baseRecoveryFiles={restore:'base-ledger-restore-observed.json',audit:'base-ledger-restored-journal.json',
 teardown:'base-ledger-restore-teardown.json'} as const;
export type BaseRecoveryDocuments=Record<keyof typeof baseRecoveryFiles,Buffer>;
const roles=Object.keys(baseRecoveryFiles) as (keyof BaseRecoveryDocuments)[];
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const parse=(bytes:Buffer)=>chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
const resource=/^db-[A-Z0-9]{8,64}(?![\s\S])/;
const hash=/^[a-f0-9]{64}(?![\s\S])/;
const base='arn:aws:cloudformation:us-east-1:720232346199:stack/';
const checkpoint=/^arn:aws:rds:us-east-1:720232346199:snapshot:orio-base-ledger-checkpoint-([a-f0-9]{12})(?![\s\S])/;
const uuid='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\\s\\S])';
const managedRdsSecret=/^arn:aws:secretsmanager:us-east-1:720232346199:secret:rds!db-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-zA-Z0-9]{6}(?![\s\S])/;
const text=(value:unknown,pattern:RegExp):value is string=>typeof value==='string'&&pattern.test(value);
const time=(value:unknown)=>typeof value==='string'?Date.parse(value):NaN;

/** Bind the owner's existing operations approval to the exact completed restore drill evidence. */
export function verifyBaseLaunchRecovery(deployment:Deployment,operations:Buffer,documents:BaseRecoveryDocuments,now:number){
 try{
  const policy=chainObject(parse(operations).baseLedgerRecovery),expected=chainObject(policy.documents);
  if(policy.status!=='APPROVED_BASE_LEDGER_RESTORE_DRILL'||deployment.chainId!=='8453'||policy.chainId!==deployment.chainId||
    policy.projectId!==deployment.projectId||policy.releaseDigest!==deployment.releaseDigest||policy.contractSetDigest!==deployment.contractSetDigest||
    !text(policy.databaseResourceId,resource)||Object.keys(expected).length!==roles.length||Object.keys(documents).length!==roles.length)
   throw Error();
  const documentDigests=Object.fromEntries(roles.map(role=>{
   const bytes=documents[role];
   if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>8192||sha(bytes)!==expected[role])throw Error();
   return [role,expected[role]];
  }));
  const restore=parse(documents.restore),audit=parse(documents.audit),teardown=parse(documents.teardown);
  const namedCheckpoint=text(restore.snapshotArn,checkpoint)?checkpoint.exec(restore.snapshotArn):null;
  const clone=namedCheckpoint?'orio-base-ledger-restore-'+namedCheckpoint[1]:'';
  if(!clone||restore.cloneIdentifier!==clone||
    !text(restore.sourceStackArn,new RegExp('^'+base+'orio-base-ledger-production-foundation/'+uuid))||
    !text(restore.restoreStackArn,new RegExp('^'+base+clone+'/'+uuid))||
    restore.status!=='PRIVATE_BASE_LEDGER_RESTORE_OBSERVED'||restore.sourceResourceId!==policy.databaseResourceId||
    !text(restore.cloneResourceId,resource)||restore.cloneResourceId===restore.sourceResourceId||
    restore.deploymentExecuted!==true||restore.closedIngress!==true||restore.tlsRequired!==true||
    audit.status!=='BASE_LEDGER_RESTORED_JOURNAL_MATCHED'||audit.sourceResourceId!==restore.sourceResourceId||
    audit.cloneResourceId!==restore.cloneResourceId||audit.checkpointArn!==restore.snapshotArn||
    audit.metadataSha256!==documentDigests.restore||!text(audit.baselineSha256,hash)||
    !text(audit.cloneManagedSecretArn,managedRdsSecret)||!text(audit.sourceCredentialArnSha256,hash)||
    sha(Buffer.from(audit.cloneManagedSecretArn))===audit.sourceCredentialArnSha256||
    teardown.status!=='PRIVATE_BASE_LEDGER_RESTORE_TEARDOWN_VERIFIED'||teardown.sourceStackArn!==restore.sourceStackArn||
    teardown.restoreStackArn!==restore.restoreStackArn||teardown.sourceResourceId!==restore.sourceResourceId||
    teardown.cloneResourceId!==restore.cloneResourceId||teardown.restoreReceiptSha256!==documentDigests.restore||
    teardown.restoreAuditSha256!==documentDigests.audit||teardown.cloneCredentialRemoved!==true||
    teardown.checkpointDeleted!==true||teardown.originalInstanceAvailable!==true||
    [restore,audit,teardown].some(report=>report.financialExecutionEnabled!==false))throw Error();
  const observedAt=time(restore.observedAt),checkedAt=time(audit.checkedAt),completedAt=time(teardown.observedAt);
  if(![observedAt,checkedAt,completedAt].every(at=>Number.isSafeInteger(at)&&at>0&&at<=now)||
    !(observedAt<=checkedAt&&checkedAt<=completedAt))throw Error();
  const snapshot=chainObject(audit.snapshot),head=chainObject(snapshot.head);
  const count=/^(?:0|[1-9][0-9]{0,19})(?![\s\S])/;
  if(![head.sequence,snapshot.accounts,snapshot.postings,snapshot.outbox].every(value=>text(value,count))||
    snapshot.outbox!==head.sequence||!text(head.eventHash,hash)||!text(snapshot.balancesDigest,hash)||!text(snapshot.outboxDigest,hash))throw Error();
  return {databaseResourceId:policy.databaseResourceId,documentDigests,completedAt};
 }catch{
  throw Error('Signed operations evidence lacks the exact completed production ledger restore drill');
 }
}
