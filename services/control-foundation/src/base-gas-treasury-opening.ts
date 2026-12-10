import type { PoolClient } from 'pg';
import { gasDigest } from './gas-policy.ts';
import { prepareBaseCompanyGasAccounting } from './base-gas-treasury-accounting.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';
import { ControlLedger } from './ledger.ts';

const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const word=(n:string|bigint)=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const asset='native:8453:ETH';
const available='gas_eth_available_8453';
const expense='gas_company_setup_expense_8453';
const capital='gas_company_contributed_capital_8453';
type Input=Parameters<typeof prepareBaseCompanyGasAccounting>[0];

/** Opening-state reconciliation only. Never treats a local certificate as
 * hosted permission to reserve ETH, enable gas, or move any reserve. */
export async function reconcileLocalBaseGasTreasuryOpening(client:PoolClient,input:Input){
 const {command:c,observation}=await prepareBaseCompanyGasAccounting(input);
 const paymaster=observation.paymaster,rotation=observation.rotationGasOpening;
 const finalizedCheckpoint=await (async()=>{
  if(rotation){
   if(rotation.contractSetDigest!==input.deployment.contractSetDigest||rotation.depositWei!==c.depositAfterWei||
      c.depositBeforeWei!=='0'||!rotation.controllerInactive||!rotation.paymasterPaused||
      BigInt(rotation.checkpoint.blockNumber)<BigInt(observation.blockNumber))
    throw Error('Rotation Gas Treasury is not at the bound first-deposit opening');
  }
  const runtime=await verifyRuntimeContractEvidence(input.deployment,input.runtimeManifest,input.first,input.second,
   Math.floor((input.clock??Date.now)()/1000));
  if(BigInt(runtime.blockNumber)<BigInt(observation.blockNumber))throw Error('Opening checkpoint precedes its finalized company deposit');
  const roles=new Map(runtime.contracts.map(r=>[r.role,r.address])),controller=roles.get(rotation?'rotation-controller':'controller');
  if(roles.get('entry-point')!==entry||roles.get('paymaster')!==paymaster||!controller)
   throw Error('Opening observation changed the approved Base Gas Treasury');
  const pin={blockHash:runtime.blockHash,requireCanonical:true};
  await Promise.all([input.first,input.second].map(async reader=>{
   const call=(to:string,data:string)=>reader.request('eth_call',[{to,data},pin]);
   const [deposit,viaPaymaster,enabled,launched]=await Promise.all([
    call(entry,'0x70a08231'+word(paymaster).slice(2)),call(paymaster,'0xc399ec88'),
    call(paymaster,'0xc7dee18f'),call(controller,'0x3c2b3f54'),
   ]);
   if(deposit!==word(c.depositAfterWei)||viaPaymaster!==deposit||enabled!==word(0n)||launched!==word(0n))
    throw Error('Finalized company gas deposit is not the paused opening baseline');
   if(rotation){
    const [revision,signer]=await Promise.all([call(paymaster,'0x7cc96380'),call(paymaster,'0x011a423c')]);
    if(revision!==word(0n)||signer!==word(0n))throw Error('Finalized rotation paymaster is already configured');
   }
  }));
  return {blockNumber:runtime.blockNumber,blockHash:runtime.blockHash};
 })();
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  const session=(await client.query<{db:string;owner:boolean}>(`SELECT current_database() AS db,
    current_user=session_user AND current_user='postgres' AS owner`)).rows[0];
  if(session?.db!=='orio_base_treasury_qualification'||!session.owner)
   throw Error('Company Gas Treasury opening audit requires the disposable database owner');
  await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL search_path=pg_catalog");
  const existing=(await client.query(`SELECT 1 FROM orio_gas.reservations WHERE quote->>'chainId'='8453' LIMIT 1`)).rowCount;
  if(existing)throw Error('Existing Base gas reservations prevent opening certification');
  const rows=(await client.query(`SELECT c.authorization_digest,c.receipt_ref,c.evidence_digest,c.deposit_wei::text,c.deposit_before_wei::text,
     c.deposit_after_wei::text,c.execution_fee_wei::text,c.l1_fee_wei::text,c.operator_fee_wei::text,
     r.journal_sequence::text,r.receipt,j.event_hash,j.external_ref,j.idempotency_key,
     s.consumer,s.operation_id
   FROM orio_gas.base_company_credit_commands c
   JOIN orio_gas.base_company_credit_receipts r ON r.authorization_id=c.authorization_id
   JOIN orio_ledger.journals j ON j.sequence=r.journal_sequence
   JOIN orio_settlement.receipt_claims s ON s.external_ref=c.receipt_ref WHERE c.authorization_id=$1`,[c.authorizationId])).rows;
  const row=rows[0],operation='company-treasury:'+c.authorizationId;
  if(rows.length!==1||row.authorization_digest!==c.authorizationDigest||row.receipt_ref!==c.receiptRef||
     row.evidence_digest!==c.evidenceDigest||row.deposit_wei!==c.depositWei||row.deposit_before_wei!==c.depositBeforeWei||
     row.deposit_after_wei!==c.depositAfterWei||row.execution_fee_wei!==c.executionFeeWei||row.l1_fee_wei!==c.l1FeeWei||
     row.operator_fee_wei!==c.operatorFeeWei||row.external_ref!==c.receiptRef||row.idempotency_key!==operation||
     row.consumer!=='gas-funding'||row.operation_id!==operation||row.receipt?.status!=='LOCAL_COMPANY_GAS_CREDIT_RECORDED'||
     row.receipt.journalSequence!==row.journal_sequence||row.receipt.evidenceDigest!==c.evidenceDigest||
     row.receipt.authorizationId!==c.authorizationId||row.receipt.financialExecutionEnabled!==false||
     row.receipt.companyNetworkFeeWei!==observation.networkFees.totalWei||row.receipt.depositWei!==c.depositWei)
   throw Error('The exact company gas credit and receipt ownership are not committed');
  const postings=(await client.query(`SELECT account_id,side,units::text FROM orio_ledger.postings
    WHERE journal_sequence=$1 ORDER BY account_id`,[row.journal_sequence])).rows;
  const expected=[
   {account_id:available,side:'debit',units:c.depositWei},
   {account_id:expense,side:'debit',units:observation.networkFees.totalWei},
   {account_id:capital,side:'credit',units:String(BigInt(c.depositWei)+BigInt(observation.networkFees.totalWei))},
  ].sort((a,b)=>a.account_id<b.account_id?-1:1);
  if(gasDigest(postings)!==gasDigest(expected))throw Error('Company gas opening journal is not exactly segregated');
  const balances=(await client.query(`SELECT id,normal_side,allow_negative,units FROM orio_ledger.balances
    WHERE asset=$1 AND (id=$2 OR starts_with(id,'gas_eth_held_')) ORDER BY id`,[asset,available])).rows;
  const free=balances.find(b=>b.id===available);
  if(!free||free.normal_side!=='debit'||free.allow_negative!==false||free.units!==c.depositAfterWei||
    balances.some(b=>b.id!==available&&b.units!=='0'))
   throw Error('Company gas opening balance has unmatched or held ETH');
  if(rotation){
   const company=(await client.query<{id:string;asset:string;normal_side:string;allow_negative:boolean;units:string}>(`SELECT
    id,asset,normal_side,allow_negative,units FROM orio_ledger.balances WHERE id=ANY($1::text[])`,[[capital,expense,'gas_network_expense_8453']])).rows;
   for(const posting of expected.filter(p=>p.account_id!==available)){
    const account=company.find(x=>x.id===posting.account_id);
    if(!account||account.asset!==asset||account.normal_side!==posting.side||account.allow_negative||account.units!==posting.units)
     throw Error('Rotation first-deposit company capital or setup expense does not match the exact journal');
   }
   if(company.some(x=>x.id==='gas_network_expense_8453'&&x.units!=='0'))
    throw Error('Rotation first-deposit already has sponsored network expenses');
  }
  const ledger=await ControlLedger.verifySnapshot(client);
  if(!ledger.ok)throw Error('Opening ledger integrity failed');
  await client.query('ROLLBACK');
  return {status:'LOCAL_COMPANY_GAS_OPENING_RECONCILED' as const,chainId:'8453',paymaster,
   authorizationId:c.authorizationId,authorizationDigest:c.authorizationDigest,receiptRef:c.receiptRef,
   depositWei:c.depositWei,availableWei:c.depositAfterWei,heldWei:'0',companyNetworkFeeWei:observation.networkFees.totalWei,
   journal:{sequence:row.journal_sequence as string,eventHash:row.event_hash as string},ledgerHead:ledger.head,
   finalizedCheckpoint,...(rotation?{rotationOpening:{openingSha256:rotation.openingSha256,contractSetDigest:rotation.contractSetDigest,
    controller:rotation.controller,walletFactory:rotation.walletFactory,localLedgerReconciled:true,hostedLedgerReconciled:false}}:{}),
   productionEvidence:false,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}
}
