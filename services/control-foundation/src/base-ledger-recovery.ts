import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { chainHash, chainObject, chainQuantity } from './chain-evidence.ts';
import { gasDigest } from './gas-policy.ts';
import { ControlLedger } from './ledger.ts';
import { verifyActivatedBaseDeployment } from './base-settlement-observer.ts';
import type { ActivatedBaseEvidenceInput } from './base-settlement-observer.ts';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const lastLog=((1n<<256n)-1n).toString();
const limit=10001;
const number=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
type Verified=Awaited<ReturnType<typeof verifyActivatedBaseDeployment>>;

async function snapshot(client:PoolClient,verified:Verified,mode:'capture'|'restore'){
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  const identity=(await client.query<{db:string;owner:boolean}>(`SELECT current_database() AS db,
    current_user=session_user AND current_user='postgres' AS owner`)).rows[0];
  if(!identity?.owner||!(mode==='capture'?identity.db==='orio_base_ledger_qualification':
    /^orio_base_ledger_restore_[a-f0-9]{12}(?![\s\S])/.test(identity.db)))
   throw Error('Unexpected disposable Base ledger recovery target');
  await client.query("SET LOCAL statement_timeout='15s'; SET LOCAL search_path=pg_catalog; SET LOCAL timezone='UTC'");
  const c=verified.configuration,a=verified.activation;
  const frame=(await client.query(`SELECT d.configuration,d.state,d.version::text,d.pending_units::text,d.company_units::text,
     d.block_number::text,d.log_index::text,b.contract_set_digest,b.activation_digest,r.receipt
   FROM orio_autonomous.deployments d JOIN orio_autonomous.base_import_bindings b ON b.deployment_id=d.id
   JOIN orio_autonomous.base_install_commands cmd ON cmd.deployment_id=d.id AND cmd.contract_set_digest=b.contract_set_digest
     AND cmd.activation_digest=b.activation_digest
   JOIN orio_autonomous.base_install_receipts r ON r.authorization_id=cmd.authorization_id
   WHERE d.id=$1 AND b.login_role='orio_base_ledger_worker'`,[c.id])).rows;
  const d=frame[0];
  if(frame.length!==1||d.contract_set_digest!==verified.runtime.contractSetDigest||d.activation_digest!==gasDigest(a)||
    gasDigest(d.configuration)!==gasDigest(c)||d.receipt?.status!=='LOCAL_BASE_LEDGER_INSTALL_RECORDED'||
    !number.test(d.block_number)||!number.test(d.log_index))
   throw Error('Recovery settlement or installation identity did not verify');
  const facts=(await client.query(`SELECT external_ref,proof,journal_sequence::text FROM orio_autonomous.facts
    WHERE deployment_id=$1 ORDER BY external_ref LIMIT $2`,[c.id,limit])).rows;
  const claims=(await client.query(`SELECT external_ref,consumer,operation_id FROM orio_settlement.receipt_claims
    ORDER BY external_ref LIMIT $1`,[limit])).rows;
  const balances=(await client.query(`SELECT id,asset,normal_side,allow_negative,units::text FROM orio_ledger.balances
    ORDER BY id LIMIT $1`,[limit])).rows;
  const outbox=(await client.query(`SELECT to_jsonb(o) AS record FROM orio_ledger.outbox o
    ORDER BY journal_sequence LIMIT $1`,[limit])).rows;
  if([facts,claims,balances,outbox].some(rows=>rows.length>=limit))throw Error('Recovery snapshot exceeds the qualified local bound');
  const positions=facts.map(f=>{
   const p=chainObject(f.proof),quiet=p.kind==='EMPTY_RANGE';
   const block=quiet?p.throughBlock:p.blockNumber,log=quiet?lastLog:p.checkpointLogIndex??p.logIndex;
   if(typeof block!=='string'||typeof log!=='string'||!number.test(block)||!number.test(log)||
     BigInt(block)<BigInt(a.blockNumber)||block===a.blockNumber&&BigInt(log)<=BigInt(a.logIndex))
    throw Error('Recovery fact precedes activation or lacks a position');
   return {block,log,hash:chainHash(p.blockHash)};
  }).sort((x,y)=>BigInt(x.block)!==BigInt(y.block)?BigInt(x.block)<BigInt(y.block)?-1:1:
   BigInt(x.log)<BigInt(y.log)?-1:BigInt(x.log)>BigInt(y.log)?1:0);
  if(new Set(positions.map(p=>p.block+':'+p.log)).size!==positions.length)
   throw Error('Recovery facts contain conflicting cursor positions');
  const anchor=positions.at(-1)??{block:a.blockNumber,log:a.logIndex,hash:a.blockHash};
  if(anchor.block!==d.block_number||anchor.log!==d.log_index)throw Error('Recovery cursor does not match its last durable fact');
  const ledger=await ControlLedger.verifySnapshot(client);
  if(!ledger.ok)throw Error('Recovery journal hash chain is invalid');
  const checkpoint={
   schemaVersion:1,chainId:'8453',deployment:c.id,contractSetDigest:d.contract_set_digest,activationDigest:d.activation_digest,
   cursor:{blockNumber:anchor.block,logIndex:anchor.log,blockHash:anchor.hash},ledgerHead:ledger.head,
   digests:{openingAndInstallation:gasDigest(d),settlementFacts:gasDigest(facts),receiptClaims:gasDigest(claims),
    balances:gasDigest(balances),outbox:gasDigest(outbox)},counts:{facts:facts.length,claims:claims.length,accounts:balances.length,outbox:outbox.length},
  };
  await client.query('ROLLBACK');
  return checkpoint;
 }catch(error){await client.query('ROLLBACK');throw error;}
}

async function verifyAnchor(input:ActivatedBaseEvidenceInput,cursor:{blockNumber:string;blockHash:string}){
 const height=BigInt(cursor.blockNumber);
 await Promise.all([input.first,input.second].map(async reader=>{
  if(chainQuantity(await reader.request('eth_chainId',[]))!==8453n)throw Error('Recovery provider chain mismatch');
  const final=chainObject(await reader.request('eth_getBlockByNumber',['finalized',false]));
  const canonical=chainObject(await reader.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
  if(chainQuantity(final.number)<height||chainQuantity(canonical.number)!==height||chainHash(canonical.hash)!==cursor.blockHash||
    chainQuantity(final.number)===height&&chainHash(final.hash)!==cursor.blockHash)
   throw Error('Recovery cursor is not canonical and finalized on both sources');
 }));
}

/** Produce minimal evidence for independent retention. No customer rows are disclosed in the result. */
export async function captureLocalBaseLedgerCheckpoint(client:PoolClient,input:ActivatedBaseEvidenceInput){
 const activation=await verifyActivatedBaseDeployment(input);
 const checkpoint=await snapshot(client,activation,'capture');
 await verifyAnchor(input,checkpoint.cursor);
 const bytes=Buffer.from(JSON.stringify(checkpoint)+'\n');
 return {bytes,sha256:sha(bytes),checkpoint};
}

/** Read-only restore validation; it cannot switch traffic or advance the ledger. */
export async function verifyLocalBaseLedgerRecovery(client:PoolClient,input:ActivatedBaseEvidenceInput,
 retained:Buffer,independentlyPinnedSha256:string){
 if(!Buffer.isBuffer(retained)||retained.length===0||retained.length>65536||
   !/^[a-f0-9]{64}(?![\s\S])/.test(independentlyPinnedSha256)||sha(retained)!==independentlyPinnedSha256)
  throw Error('Recovery checkpoint does not match the independently retained bytes');
 const expected=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(retained)));
 const activation=await verifyActivatedBaseDeployment(input);
 const checkpoint=await snapshot(client,activation,'restore');
 if(gasDigest(expected)!==gasDigest(checkpoint))throw Error('Restored ledger does not match the retained recovery checkpoint');
 await verifyAnchor(input,checkpoint.cursor);
 return {status:'LOCAL_READ_ONLY_BASE_RECOVERY_VERIFIED' as const,checkpointSha256:independentlyPinnedSha256,
  cursor:checkpoint.cursor,ledgerHead:checkpoint.ledgerHead,financialExecutionEnabled:false,resumeAuthorized:false};
}
