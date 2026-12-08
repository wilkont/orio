import {createHash} from 'node:crypto';
import type {Deployment} from '../../src/release.ts';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value));
const base='arn:aws:cloudformation:us-east-1:720232346199:stack/';
const id='1a2b3c4d5e6f';

export function syntheticRecoveryBundle(deployment:Deployment,now:number,
 change?:'missing-teardown'|'wrong-clone'|'different-release'|'future-report'|'different-receipt'|'reused-credential'|'retained-credential'|'missing-outbox-digest'){
 const sourceStackArn=base+'orio-base-ledger-production-foundation/66bc78b0-9227-4191-91e4-0a5bd14c45ca';
 const cloneIdentifier='orio-base-ledger-restore-'+id;
 const restoreStackArn=base+cloneIdentifier+'/66bc78b0-9227-4191-91e4-0a5bd14c45cb';
 const sourceResourceId='db-FIXTURESOURCE',cloneResourceId='db-FIXTURECLONE';
 const checkpointArn='arn:aws:rds:us-east-1:720232346199:snapshot:orio-base-ledger-checkpoint-'+id;
 const cloneManagedSecretArn='arn:aws:secretsmanager:us-east-1:720232346199:secret:rds!db-12345678-1234-1234-1234-123456789abc-AbC123';
 const restore=encode({status:'PRIVATE_BASE_LEDGER_RESTORE_OBSERVED',observedAt:new Date(now-3000).toISOString(),
  sourceStackArn,restoreStackArn,sourceResourceId,cloneResourceId,snapshotArn:checkpointArn,cloneIdentifier,
  deploymentExecuted:true,closedIngress:true,tlsRequired:true,financialExecutionEnabled:false});
 const audit=encode({status:'BASE_LEDGER_RESTORED_JOURNAL_MATCHED',checkedAt:new Date(now-2000).toISOString(),
  sourceResourceId,cloneResourceId:change==='wrong-clone'?'db-FIXTUREOTHER':cloneResourceId,checkpointArn,
  metadataSha256:change==='different-receipt'?'a'.repeat(64):sha(restore),baselineSha256:'b'.repeat(64),
  cloneManagedSecretArn,sourceCredentialArnSha256:change==='reused-credential'?sha(Buffer.from(cloneManagedSecretArn)):'e'.repeat(64),
  snapshot:{head:{sequence:'1',eventHash:'c'.repeat(64)},accounts:'3',postings:'2',outbox:'1',balancesDigest:'d'.repeat(64),
   outboxDigest:change==='missing-outbox-digest'?undefined:'f'.repeat(64)},
  financialExecutionEnabled:false});
 const teardown=encode({status:'PRIVATE_BASE_LEDGER_RESTORE_TEARDOWN_VERIFIED',observedAt:new Date(change==='future-report'?now+1:now-1000).toISOString(),
  sourceStackArn,restoreStackArn,sourceResourceId,cloneResourceId,restoreReceiptSha256:sha(restore),
  checkpointDeleted:change!=='missing-teardown',originalInstanceAvailable:true,restoreAuditSha256:sha(audit),
  cloneCredentialRemoved:change!=='retained-credential',financialExecutionEnabled:false});
 const recoveryDocuments={restore,audit,teardown};
 return {recoveryDocuments,baseLedgerRecovery:{status:'APPROVED_BASE_LEDGER_RESTORE_DRILL',chainId:'8453',projectId:deployment.projectId,
  releaseDigest:change==='different-release'?'0'.repeat(64):deployment.releaseDigest,contractSetDigest:deployment.contractSetDigest,
  databaseResourceId:sourceResourceId,documents:Object.fromEntries(Object.entries(recoveryDocuments).map(([role,bytes])=>[role,sha(bytes)]))}};
}
