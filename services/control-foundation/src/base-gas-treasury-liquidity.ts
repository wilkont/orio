import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { chainObject } from './chain-evidence.ts';
import type { ReserveReader } from './chain-rpc.ts';
import { gasDigest } from './gas-policy.ts';
import { ControlLedger } from './ledger.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';

const entry='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const asset='native:8453:ETH',availableId='gas_eth_available_8453';
const address=/^0x[0-9a-f]{40}(?![\s\S])/;
const hash=/^[a-f0-9]{64}(?![\s\S])/;
const integer=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const uint=(v:unknown):bigint=>{
 if(typeof v!=='string'||!integer.test(v)||BigInt(v)>=1n<<256n)throw Error('Invalid treasury ETH amount');
 return BigInt(v);
};
const word=(v:string)=>BigInt(v).toString(16).padStart(64,'0');

/** Pure advisory classification. A matching balance cannot clear an unresolved
 * submission. This calculation never grants gas or authorizes a top-up. */
export function classifyBaseGasLiquidity(input:{
 availableWei:string;heldWei:string;depositWei:string;uncertainReservations:number;
 lowWaterAvailableWei:string;targetDepositWei:string;maxAdvisoryTopUpWei:string;
}){
 const available=uint(input.availableWei),held=uint(input.heldWei),deposit=uint(input.depositWei),
  low=uint(input.lowWaterAvailableWei),target=uint(input.targetDepositWei),cap=uint(input.maxAdvisoryTopUpWei);
 if(low===0n||target<=low||cap===0n||cap>target||!Number.isSafeInteger(input.uncertainReservations)||input.uncertainReservations<0)
  throw Error('Invalid treasury advisory thresholds or count');
 const discrepancy=deposit-available-held;
 const safe=discrepancy===0n&&input.uncertainReservations===0;
 const deficit=target>deposit?target-deposit:0n;
 const status=!safe?'RECONCILIATION_REQUIRED':available>=low?'ABOVE_LOW_WATER':
  deficit===0n?'LOW_AVAILABLE_NO_TOP_UP':'LOW_WATER_REPLENISHMENT_REVIEW';
 return {status,depositWei:String(deposit),bookAvailableWei:String(available),heldWei:String(held),
  netUnreconciledWei:String(discrepancy),uncertainReservations:input.uncertainReservations,
  advisoryTopUpWei:status==='LOW_WATER_REPLENISHMENT_REVIEW'?String(deficit<cap?deficit:cap):null,
  transferAuthorized:false,financialExecutionEnabled:false};
}

/** Disconnected local evidence only; approved-looking policy bytes cannot
 * authorize funding or serve as a production attestation. */
export async function observeLocalBaseGasLiquidity(client:PoolClient,input:{
 contractSetDigest:string;runtimeManifest:Buffer;policyBytes:Buffer;expectedPolicySha256:string;
 first:ReserveReader;second:ReserveReader;clock?:()=>number;
}){
 const clock=input.clock??Date.now;
 const started=clock();
 if(!Buffer.isBuffer(input.policyBytes)||!input.policyBytes.length||input.policyBytes.length>65536||
    createHash('sha256').update(input.policyBytes).digest('hex')!==input.expectedPolicySha256)
  throw Error('Treasury thresholds are not the independently pinned policy bytes');
 const policy=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input.policyBytes)));
 const keys=['schemaVersion','chainId','contractSetDigest','paymaster','lowWaterAvailableWei','targetDepositWei',
  'maxAdvisoryTopUpWei','maximumFinalizedAgeSeconds'];
 if(!Number.isSafeInteger(started)||started<0||Object.keys(policy).length!==keys.length||keys.some(k=>!Object.hasOwn(policy,k))||
    policy.schemaVersion!==1||policy.chainId!=='8453'||policy.contractSetDigest!==input.contractSetDigest||
    typeof policy.paymaster!=='string'||!address.test(policy.paymaster)||typeof policy.maximumFinalizedAgeSeconds!=='number'||
    !Number.isSafeInteger(policy.maximumFinalizedAgeSeconds)||policy.maximumFinalizedAgeSeconds<1||policy.maximumFinalizedAgeSeconds>3600)
  throw Error('Invalid pinned Base Gas Treasury monitoring scope');
 const thresholds={lowWaterAvailableWei:String(uint(policy.lowWaterAvailableWei)),targetDepositWei:String(uint(policy.targetDepositWei)),
  maxAdvisoryTopUpWei:String(uint(policy.maxAdvisoryTopUpWei))};
 classifyBaseGasLiquidity({...thresholds,availableWei:'0',heldWei:'0',depositWei:'0',uncertainReservations:0});
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:input.contractSetDigest},input.runtimeManifest,
  input.first,input.second,Math.floor(started/1000));
 const roles=new Map(runtime.contracts.map(x=>[x.role,x.address]));
 const paymaster=policy.paymaster;
 if(roles.get('paymaster')!==paymaster||roles.get('entry-point')!==entry||!roles.has('launch-authority'))
  throw Error('Treasury policy does not match the approved paymaster and EntryPoint');
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const read=async(reader:ReserveReader)=>{
  const call=(to:string,data:string)=>reader.request('eth_call',[{to,data},pin]);
  const [deposit,viaPaymaster,owner,point]=await Promise.all([
   call(entry,'0x70a08231'+word(paymaster)),call(paymaster,'0xc399ec88'),
   call(paymaster,'0x8da5cb5b'),call(paymaster,'0xb0d691fe'),
  ]);
  if(typeof deposit!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(deposit)||deposit!==viaPaymaster||
    owner!=='0x'+word(roles.get('launch-authority')!)||point!=='0x'+word(entry))
   throw Error('Finalized Base Gas Treasury readback did not verify');
  return BigInt(deposit).toString();
 };
 const [a,b]=await Promise.all([read(input.first),read(input.second)]);
 if(a!==b)throw Error('Base Gas Treasury provider deposits disagree');
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL search_path=pg_catalog");
  const identity=(await client.query(`SELECT current_database() AS db,
    current_user=session_user AND current_user='postgres' AS audit_owner`)).rows[0];
  if(identity?.db!=='orio_base_treasury_qualification'||!identity.audit_owner)
   throw Error('Liquidity audit requires the dedicated disposable database owner');
  const funded=(await client.query<{digest:string}>(`SELECT c.evidence_digest AS digest
    FROM orio_gas.base_company_credit_commands c
    JOIN orio_gas.base_company_credit_receipts r ON r.authorization_id=c.authorization_id
    JOIN orio_ledger.journals j ON j.sequence=r.journal_sequence AND j.external_ref=c.receipt_ref
    JOIN orio_settlement.receipt_claims s ON s.external_ref=c.receipt_ref
    WHERE s.consumer='gas-funding' AND s.operation_id='company-treasury:'||c.authorization_id LIMIT 2`)).rows;
  if(funded.length!==1||!hash.test(funded[0]!.digest))throw Error('Missing exact local company treasury funding journal');
  const bks=(await client.query(`SELECT id,asset,normal_side,allow_negative,units FROM orio_ledger.balances
   WHERE id=$1 OR (asset=$2 AND starts_with(id,'gas_eth_held_')) LIMIT 5001`,[availableId,asset])).rows;
  const free=bks.find(b=>b.id===availableId);
  if(!free||bks.length>5000||bks.some(b=>b.asset!==asset||b.normal_side!=='debit'||b.allow_negative!==false))
   throw Error('Treasury ledger lacks exact available/held account definitions');
  const r=(await client.query(`SELECT r.transaction_id,r.quote->>'maximumNetworkWei' AS maximum,
    EXISTS(SELECT FROM orio_gas.submissions s WHERE s.transaction_id=r.transaction_id) AS submitted,
    EXISTS(SELECT FROM orio_gas.costs c WHERE c.transaction_id=r.transaction_id) AS costs,
    EXISTS(SELECT FROM orio_gas.closures c WHERE c.transaction_id=r.transaction_id) AS closed
    FROM orio_gas.reservations r WHERE r.quote->>'chainId'='8453' LIMIT 5001`)).rows;
  if(r.length>5000)throw Error('Treasury observation exceeds the qualified local reservation bound');
  const byId=new Map(bks.filter(b=>b.id!==availableId).map(b=>[b.id,uint(b.units)]));
  let held=0n,uncertain=0;
  for(const item of r){
   const id='gas_eth_held_'+gasDigest(item.transaction_id);
   const amount=byId.get(id);
   if(amount===undefined||item.closed&&amount!==0n||!item.closed&&amount>uint(item.maximum))
    throw Error('Treasury gas reservation does not match its protected ETH hold');
   if(!item.closed&&(item.submitted||item.costs))uncertain++;
   if(!item.closed&&!item.submitted&&!item.costs&&amount!==uint(item.maximum))
    throw Error('Unsubmitted treasury gas reservation changed its ETH hold');
   held+=amount;
   byId.delete(id);
  }
  if([...byId.values()].some(amount=>amount!==0n))throw Error('Treasury ledger contains an unmatched ETH hold');
  const ledger=await ControlLedger.verifySnapshot(client);
  if(!ledger.ok||!hash.test(ledger.head.eventHash))throw Error('Treasury ledger integrity failed');
  const finished=clock();
  if(!Number.isSafeInteger(finished)||finished<started||
    BigInt(Math.floor(finished/1000))-BigInt(runtime.blockTimestamp)>BigInt(policy.maximumFinalizedAgeSeconds))
   throw Error('Finalized Base Gas Treasury observation expired');
  const report=classifyBaseGasLiquidity({...thresholds,availableWei:free.units,heldWei:String(held),depositWei:a!,uncertainReservations:uncertain});
  await client.query('ROLLBACK');
  return {...report,scope:'DISPOSABLE_LOCAL_LIQUIDITY_OBSERVATION' as const,paymaster,policySha256:input.expectedPolicySha256,
   fundingEvidenceDigest:funded[0]!.digest,ledgerHead:ledger.head,
   checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash},productionEvidence:false};
 }catch(error){await client.query('ROLLBACK');throw error;}
}
