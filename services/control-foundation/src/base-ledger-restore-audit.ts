import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {ControlLedger} from './ledger.ts';
import type {Checkpoint} from './ledger.ts';
import {gasDigest} from './gas-policy.ts';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const count=/^(?:0|[1-9][0-9]{0,19})(?![\s\S])/;
const hash=/^[a-f0-9]{64}(?![\s\S])/;
const resource=/^db-[A-Z0-9]{8,64}(?![\s\S])/;
const managedRdsSecret=/^arn:aws:secretsmanager:us-east-1:720232346199:secret:rds!db-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-zA-Z0-9]{6}(?![\s\S])/;

interface RestoreSnapshot {
 head:Checkpoint;accounts:string;postings:string;outbox:string;balancesDigest:string;outboxDigest:string;
}

export interface BaseLedgerRestoreBaseline {
 status:'BASE_LEDGER_CHECKPOINT_BASELINE_RECORDED';sourceResourceId:string;checkpointArn:string;
 sourceCredentialArnSha256:string;snapshot:RestoreSnapshot;
}

/** Admit metadata for the exact database after its physical identity has verified. */
export function requireBaseLedgerManagedCredential(secret:unknown,sourceCredentialArnSha256?:string) {
 const info=secret as {SecretArn?:unknown;SecretStatus?:unknown}|undefined;
 const arn=info?.SecretArn;
 if(info?.SecretStatus!=='active'||typeof arn!=='string'||!managedRdsSecret.test(arn))
  throw Error('Expected an active, account-bound RDS managed credential');
 const arnSha256=sha(Buffer.from(arn));
 if(sourceCredentialArnSha256!==undefined&&(!hash.test(sourceCredentialArnSha256)||arnSha256===sourceCredentialArnSha256))
  throw Error('Restore credential must differ from the exact source credential');
 return {arn,arnSha256};
}

/** Runs on the caller's read-only SQL snapshot after its physical DB identity and TLS are verified.
 * Only counts and digests leave the session. The checkpoint must describe the exact backup boundary. */
export async function observeBaseLedgerRestoreSnapshot(client:PoolClient,expected?:RestoreSnapshot):Promise<RestoreSnapshot>{
 const journal=await ControlLedger.verifySnapshot(client,expected?.head);
 if(!journal.ok)throw Error('Restored journal integrity did not verify');
 const {rows}=await client.query<{
  accounts:string;postings:string;outbox:string;balances_digest:string;outbox_digest:string;
 }>(`SELECT (SELECT count(*)::text FROM orio_ledger.accounts) AS accounts,
    (SELECT count(*)::text FROM orio_ledger.postings) AS postings,
    (SELECT count(*)::text FROM orio_ledger.outbox) AS outbox,
    (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(id,asset,normal_side,allow_negative,units::text)
       ORDER BY id COLLATE "C"),'[]'::jsonb)::text,'UTF8')),'hex') FROM orio_ledger.balances) AS balances_digest,
    (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(journal_sequence::text,attempts,token::text,
       extract(epoch from leased_until)::text,extract(epoch from next_attempt_at)::text,
       extract(epoch from delivered_at)::text,extract(epoch from dead_letter_at)::text)
       ORDER BY journal_sequence),'[]'::jsonb)::text,'UTF8')),'hex') FROM orio_ledger.outbox) AS outbox_digest`);
 const totals=rows[0];
 if(!totals||![totals.accounts,totals.postings,totals.outbox].every(v=>count.test(v))||
   ![totals.balances_digest,totals.outbox_digest].every(v=>hash.test(v))||
   totals.outbox!==journal.head.sequence)throw Error('Restored journal counts or digests are invalid');
 const snapshot={head:journal.head,accounts:totals.accounts,postings:totals.postings,outbox:totals.outbox,
  balancesDigest:totals.balances_digest,outboxDigest:totals.outbox_digest};
 if(expected&&gasDigest(snapshot)!==gasDigest(expected))throw Error('Restored ledger differs from the exact checkpoint baseline');
 return snapshot;
}

export function readBaseLedgerRestoreBaseline(bytes:Buffer,expectedDigest:string,sourceResourceId:string,checkpointArn:string){
 if(bytes.length>8192||sha(bytes)!==expectedDigest||!resource.test(sourceResourceId)||
  !/^arn:aws:rds:us-east-1:720232346199:snapshot:orio-base-ledger-checkpoint-[a-f0-9]{12}(?![\s\S])/.test(checkpointArn))
  throw Error('Expected an independently pinned production ledger checkpoint baseline');
 const baseline=JSON.parse(bytes.toString('utf8')) as BaseLedgerRestoreBaseline;
 const s=baseline?.snapshot;
 if(baseline?.status!=='BASE_LEDGER_CHECKPOINT_BASELINE_RECORDED'||baseline.sourceResourceId!==sourceResourceId||baseline.checkpointArn!==checkpointArn||
  typeof baseline.sourceCredentialArnSha256!=='string'||!hash.test(baseline.sourceCredentialArnSha256)||!s||!s.head||
  ![s.head.sequence,s.accounts,s.postings,s.outbox].every(v=>typeof v==='string'&&count.test(v))||
  ![s.head.eventHash,s.balancesDigest,s.outboxDigest].every(v=>typeof v==='string'&&hash.test(v))||s.outbox!==s.head.sequence)
  throw Error('Baseline identity or digest data does not match the reviewed checkpoint');
 return baseline;
}
