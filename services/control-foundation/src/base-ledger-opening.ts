import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { verifyRunningBaseLedgerTarget } from './base-ledger-admission.ts';
import type { verifyBaseLedgerAdmission } from './base-ledger-admission.ts';
import { verifyBaseRuntimeAndReserve } from './base-reserve-custody.ts';
import { verifyActivatedBaseDeployment } from './base-settlement-observer.ts';
import type { ActivatedBaseEvidenceInput, BaseSettlementReader } from './base-settlement-observer.ts';
import { chainObject } from './chain-evidence.ts';
import type { BaseCustodyReader } from './chain-rpc.ts';
import { gasDigest } from './gas-policy.ts';
import { ControlLedger } from './ledger.ts';
import { initialMonetaryState } from './monetary-engine.ts';

type Admission=Awaited<ReturnType<typeof verifyBaseLedgerAdmission>>;
type OpeningReader=BaseSettlementReader&BaseCustodyReader;
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const empty='0'.repeat(64);
const endOfBlock=((1n<<256n)-1n).toString();
const equal=(a:unknown,b:unknown)=>gasDigest(a)===gasDigest(b);
const baseEntryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const weiWord=/^0x[0-9a-f]{64}(?![\s\S])/;

export const hostedGasOpeningJournalSql=`SELECT c.authorization_id,c.evidence_digest,c.deposit_wei::text,
  r.journal_sequence::text,j.event_hash FROM orio_gas.base_company_credit_commands c
 JOIN orio_gas.base_company_credit_receipts r USING(authorization_id)
 JOIN orio_ledger.journals j ON j.sequence=r.journal_sequence AND j.external_ref=c.receipt_ref
 JOIN orio_settlement.receipt_claims s ON s.external_ref=c.receipt_ref
 WHERE c.login_role='orio_base_treasury_credit_worker' AND c.deposit_before_wei=0
   AND c.deposit_wei=c.deposit_after_wei AND c.deposit_wei=$1::numeric
   AND j.idempotency_key='company-treasury:'||c.authorization_id
   AND s.consumer='gas-funding' AND s.operation_id=j.idempotency_key
   AND r.receipt=jsonb_build_object('status','HOSTED_COMPANY_GAS_CREDIT_RECORDED','authorizationId',c.authorization_id,
     'evidenceDigest',c.evidence_digest,'journalSequence',r.journal_sequence::text,'depositWei',c.deposit_wei::text,
     'companyNetworkFeeWei',(c.execution_fee_wei+c.l1_fee_wei+c.operator_fee_wei)::text,'financialExecutionEnabled',false)
   AND (SELECT count(*) FROM orio_ledger.postings p WHERE p.journal_sequence=j.sequence)=3
   AND NOT EXISTS (SELECT FROM (VALUES
     ('gas_eth_available_8453','debit',c.deposit_wei),
     ('gas_company_setup_expense_8453','debit',c.execution_fee_wei+c.l1_fee_wei+c.operator_fee_wei),
     ('gas_company_contributed_capital_8453','credit',c.deposit_wei+c.execution_fee_wei+c.l1_fee_wei+c.operator_fee_wei)
   ) AS expected(account_id,side,units) WHERE NOT EXISTS (
     SELECT FROM orio_ledger.postings p JOIN orio_ledger.balances b ON b.id=p.account_id
      WHERE p.journal_sequence=j.sequence AND p.account_id=expected.account_id AND p.side::text=expected.side
        AND p.units::numeric=expected.units AND b.units::numeric=expected.units AND b.normal_side::text=expected.side
        AND b.asset='native:8453:ETH' AND NOT b.allow_negative))
   AND NOT EXISTS (SELECT FROM orio_gas.reservations WHERE quote->>'chainId'='8453')
   AND NOT EXISTS (SELECT FROM orio_ledger.balances WHERE asset='native:8453:ETH' AND starts_with(id,'gas_eth_held_') AND units<>'0')
 LIMIT 2`;

/** Read-only evidence for the separate issuance authorization. The caller uses
 * verified admission and a hostname-verified TLS connection to the freshly
 * observed AWS target. No change to concurrency, ledger state or issuance. */
export async function observeHostedBaseLedgerOpening(input:{admission:Admission;activationArchiveBytes:Buffer;
 runtimeManifest:Buffer;initialReadbackDigest:string;runningAwsReadback:unknown;first:OpeningReader;second:OpeningReader;
 connect:()=>Promise<PoolClient>;clock?:()=>number}){
 const {admission,first,second,runtimeManifest,activationArchiveBytes,initialReadbackDigest}=input;
 const clock=input.clock??Date.now,now=clock();
 if(admission.status!=='SIGNED_BASE_LEDGER_INSTALLATION_VERIFIED'||!Number.isSafeInteger(now)||
   now<admission.issuedAt||now>=admission.expiresAt||!digest.test(initialReadbackDigest)||initialReadbackDigest===empty||
   sha(activationArchiveBytes)!==admission.activationArchiveSha256||sha(runtimeManifest)!==admission.contractSetDigest||
   !equal([first.sourceId,second.sourceId],admission.scope.providers))
  throw Error('Opening audit differs from the verified installation scope');
 const {observedAt}=verifyRunningBaseLedgerTarget({...admission.scope,authorizationId:admission.authorizationId},input.runningAwsReadback,now);
 const archive=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(activationArchiveBytes)));
 const chain={first,second,runtimeManifest,contractSetDigest:admission.contractSetDigest,nowSeconds:Math.floor(now/1000)};
 const commitment=await verifyActivatedBaseDeployment({...chain,deployment:archive.deployment as ActivatedBaseEvidenceInput['deployment'],
  activation:archive.activation as ActivatedBaseEvidenceInput['activation']});
 const {reserve}=await verifyBaseRuntimeAndReserve(chain);
 if(!equal(commitment.configuration,admission.configuration)||gasDigest(commitment.activation)!==admission.activationDigest||
    commitment.openingEvidenceDigest!=='0x'+empty||reserve.checkpoint.blockHash!==commitment.runtime.blockHash||
    reserve.checkpoint.blockNumber!==commitment.runtime.blockNumber||reserve.status!=='ONCHAIN_RESERVE_ARITHMETIC_MATCHED'||
    reserve.referencePriceUsd36!==String(10n**36n)||
    [reserve.version,reserve.supplyAtoms,reserve.roundingUsd54,...Object.values(reserve.units)].some(units=>units!=='0'))
  throw Error('Opening requires the committed and closed Base reserve at the same finalized checkpoint');

 const c=commitment.configuration,checkpoint=reserve.checkpoint;
 const roles=new Map(commitment.runtime.contracts.map(row=>[row.role,row.address]));
 const paymaster=roles.get('paymaster');
 if(!paymaster||roles.get('entry-point')!==baseEntryPoint)throw Error('Opening requires the approved Base Gas Treasury contracts');
 const pin={blockHash:checkpoint.blockHash,requireCanonical:true};
 const depositWords=await Promise.all([first,second].map(async source=>{
  const [entryDeposit,viaPaymaster]=await Promise.all([
   source.request('eth_call',[{to:baseEntryPoint,data:'0x70a08231'+paymaster.slice(2).padStart(64,'0')},pin]),
   source.request('eth_call',[{to:paymaster,data:'0xc399ec88'},pin]),
  ]);
  if(typeof entryDeposit!=='string'||!weiWord.test(entryDeposit)||BigInt(entryDeposit)===0n||entryDeposit!==viaPaymaster)
   throw Error('Opening Gas Treasury deposit is missing or differs from the paymaster');
  return entryDeposit;
 }));
 if(depositWords[0]!==depositWords[1])throw Error('Opening Gas Treasury providers disagree');
 const depositWei=BigInt(depositWords[0]!).toString();
 const asset=`erc20:8453:${c.master}`;
 const client=await input.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='10s'; SET LOCAL lock_timeout='2s'");
  const [session]= (await client.query(`SELECT current_database() AS db,
   session_user=current_user AND current_user='orio_base_admin' AND EXISTS
    (SELECT FROM pg_database WHERE datname=current_database() AND datdba=current_user::regrole) AS owner,
   coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
   pg_is_in_recovery() AS standby`)).rows;
  if(session?.db!==admission.scope.databaseName||session.owner!==true||session.tls!==true||session.standby!==false)
   throw Error('Opening audit requires a TLS session to the production ledger owner on the primary');
  const frames=(await client.query(`SELECT d.configuration,d.state,d.version::text,d.pending_units::text,d.company_units::text,
    d.block_number::text,d.log_index::text,r.receipt,e.activation_archive_sha256,e.runtime_manifest_sha256,e.first_provider,e.second_provider
   FROM orio_autonomous.deployments d JOIN orio_autonomous.base_import_bindings b ON b.deployment_id=d.id
   JOIN orio_autonomous.base_install_commands cmd ON cmd.deployment_id=d.id AND cmd.contract_set_digest=b.contract_set_digest
    AND cmd.activation_digest=b.activation_digest
   JOIN orio_autonomous.base_install_receipts r ON r.authorization_id=cmd.authorization_id
   JOIN orio_autonomous.base_writer_evidence e ON e.authorization_id=cmd.authorization_id
   WHERE d.id=$1 AND b.login_role='orio_base_ledger_worker' AND b.contract_set_digest=$2 AND b.activation_digest=$3 AND cmd.authorization_id=$4`,
   [c.id,admission.contractSetDigest,admission.activationDigest,admission.authorizationId])).rows;
  const frame=frames[0],receipt=frame?.receipt;
  if(frames.length!==1||!frame||receipt?.status!=='HOSTED_BASE_LEDGER_INSTALL_RECORDED'||receipt.authorizationId!==admission.authorizationId||
     receipt.authorizationDigest!==admission.authorizationDigest||receipt.readbackDigest!==initialReadbackDigest||
     receipt.financialExecutionEnabled!==false||typeof receipt.installedAtMs!=='string'||
     !/^[1-9][0-9]{0,15}(?![\s\S])/.test(receipt.installedAtMs)||BigInt(receipt.installedAtMs)>BigInt(now)||
     BigInt(receipt.installedAtMs)<BigInt(admission.issuedAt)||BigInt(receipt.installedAtMs)>=BigInt(admission.expiresAt)||
     frame.activation_archive_sha256!==admission.activationArchiveSha256||frame.runtime_manifest_sha256!==admission.contractSetDigest||
     !equal([frame.first_provider,frame.second_provider],admission.scope.providers)||!equal(frame.configuration,c)||
     !equal(frame.state,initialMonetaryState(asset,'autonomous:fixed-master',c.masterDecimals))||
     [frame.version,frame.pending_units,frame.company_units].some(n=>n!=='0'))
   throw Error('Production installation receipt, writer evidence or genesis ledger did not reconcile');
  if(frame.block_number!==checkpoint.blockNumber||frame.log_index!==endOfBlock)
   throw Error('Production writer has not completed the common finalized checkpoint');
  const witnesses=await client.query(`SELECT proof->>'blockHash' AS hash FROM orio_autonomous.facts WHERE deployment_id=$1
    AND proof->>'kind'='EMPTY_RANGE' AND proof->>'throughBlock'=$2 LIMIT 2`,[c.id,checkpoint.blockNumber]);
  if(witnesses.rows.length!==1||witnesses.rows[0]?.hash!==checkpoint.blockHash)
   throw Error('Production cursor lacks the canonical empty-range witness');
  const [clean]=(await client.query(`SELECT NOT EXISTS (SELECT FROM orio_autonomous.facts WHERE deployment_id=$1
     AND (proof->>'kind' IS DISTINCT FROM 'EMPTY_RANGE' OR journal_sequence IS NOT NULL))
    AND NOT EXISTS (SELECT FROM orio_ledger.balances WHERE asset IN ($2,$3) AND units<>'0') AS closed`,
   [c.id,asset,`erc20:8453:${c.currency}`])).rows;
  if(clean?.closed!==true)throw Error('The closed ledger has monetary activity or balances');
  const treasury=(await client.query<{authorization_id:string;evidence_digest:string;deposit_wei:string;
    journal_sequence:string;event_hash:string}>(hostedGasOpeningJournalSql,[depositWei])).rows;
  const gas=treasury[0];
  if(treasury.length!==1||!gas||gas.deposit_wei!==depositWei||
     ![gas.authorization_id,gas.evidence_digest,gas.event_hash].every(d=>digest.test(d)&&d!==empty)||
     !/^[1-9][0-9]{0,18}(?![\s\S])/.test(gas.journal_sequence))
   throw Error('Opening Gas Treasury deposit lacks its exact segregated hosted journal');
  const ledger=await ControlLedger.verifySnapshot(client,{sequence:gas.journal_sequence,eventHash:gas.event_hash});
  if(!ledger.ok)throw Error('Production control ledger journal integrity failed');
  const finished=clock();
  if(!Number.isSafeInteger(finished)||finished<now||finished>=admission.expiresAt||finished-observedAt>300_000)
   throw Error('Opening reconciliation expired during capture');
  return {status:'HOSTED_BASE_LEDGER_OPENING_RECONCILED' as const,chainId:'8453' as const,
   projectDeploymentId:c.id,releaseDigest:admission.releaseDigest,contractSetDigest:admission.contractSetDigest,
   approvalSetDigest:commitment.approvalSetDigest,commitmentDigest:admission.activationDigest,
   authorizationId:admission.authorizationId,installationReceiptDigest:gasDigest(receipt),
   runningAwsReadbackDigest:gasDigest(input.runningAwsReadback),databaseResourceId:admission.scope.databaseResourceId,
   writerVersionArn:admission.scope.functionVersionArn,writerCodeSha256Base64:admission.scope.codeSha256Base64,
   cursor:{...checkpoint,logIndex:endOfBlock},reserveDigest:gasDigest(reserve),ledgerHead:ledger.head,
   gasTreasury:{paymaster,depositWei,authorizationId:gas.authorization_id,fundingEvidenceDigest:gas.evidence_digest,
    journalSequence:gas.journal_sequence,journalEventHash:gas.event_hash},
   verifiedAtMs:finished,financialExecutionEnabled:false as const};
 }finally{
  try{await client.query('ROLLBACK');}finally{client.release();}
 }
}
