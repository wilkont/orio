import { gasDigest } from './gas-policy.ts';
import { baseNativeUsdc as usdc,circleImplementationSlot } from './chain-rpc.ts';
import type { BaseCustodyReader } from './chain-rpc.ts';
import { verifyRuntimeContractEvidence } from './runtime-contract-evidence.ts';
import type { PoolClient } from 'pg';
import { ControlLedger } from './ledger.ts';

const word=(n:string|bigint)=>BigInt(n).toString(16).padStart(64,'0');
const fullWord=/^0x[0-9a-f]{64}(?![\s\S])/;
const units=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const lastLog=((1n<<256n)-1n).toString();
const boolean=(n:bigint)=>{
 if(n!==0n&&n!==1n)throw Error('Unexpected issuer or oracle boolean encoding');
 return n===1n;
};

/** Observe exact native-USDC units and recorded obligations at one finalized block.
 * No custodian/legal attestation, partner endorsement, transfer or ledger write. */
export async function observeBaseReserveCustody(input:{
 contractSetDigest:string;runtimeManifest:Buffer;first:BaseCustodyReader;second:BaseCustodyReader;nowSeconds?:number;
 runtimeProfile?:'rotation-opening';
}){
 return (await verifyBaseRuntimeAndReserve(input)).reserve;
}

/** Verify runtime and custody together so callers can reuse the same checkpoint. */
export async function verifyBaseRuntimeAndReserve(input:Parameters<typeof observeBaseReserveCustody>[0]){
 const {first,second}=input;
 const runtime=await verifyRuntimeContractEvidence({chainId:'8453',contractSetDigest:input.contractSetDigest},
  input.runtimeManifest,first,second,input.nowSeconds);
 const roles=new Map(runtime.contracts.map(r=>[r.role,r.address]));
 const address=(role:string)=>{
  const value=roles.get(role);
  if(!value)throw Error(`Missing required Base reserve runtime role: ${role}`);
  return value;
 };
 const rotation=input.runtimeProfile==='rotation-opening';
 const controller=address(rotation?'rotation-controller':'controller'),vault=address('reserve-vault'),
  claims=address(rotation?'original-claims':'withdrawal-claims'),currency=address('currency'),
  oracle=address(rotation?'original-oracle':'reserve-oracle'),implementation=address('master-implementation');
 if(address(rotation?'original-master':'master')!==usdc)throw Error('Reserve observation requires Circle native Base USDC');
 const pin={blockHash:runtime.blockHash,requireCanonical:true};
 const read=async(reader:BaseCustodyReader)=>{
  const call=async(to:string,data:string,n=1)=>{
   const reply=await reader.request('eth_call',[{to,data},pin]);
   if(typeof reply!=='string'||!(n===1?fullWord:/^0x[0-9a-f]{128}(?![\s\S])/).test(reply))
    throw Error('Incomplete finalized Base reserve readback');
   return reply;
  };
  const number=async(to:string,data:string)=>BigInt(await call(to,data));
  const pointer=await reader.request('eth_getStorageAt',[usdc,circleImplementationSlot,pin]);
  if(pointer!=='0x'+word(implementation))throw Error('Native USDC implementation differs from the reviewed manifest');
  const bindings=[
   [controller,'0xee97f7f3',usdc],[controller,'0xfbfa77cf',vault],[controller,'0xa247bc32',claims],
   [controller,'0xe5a6b10f',currency],[controller,'0x7dc0d1d0',oracle],
   [vault,'0xf77c4791',controller],[vault,'0xd2541e44',usdc],
   [claims,'0xf77c4791',controller],[claims,'0x38d52e0f',usdc],
  ] as const;
  await Promise.all(bindings.map(async ([target,selector,expected])=>{
   if(await call(target,selector)!=='0x'+word(expected))throw Error('Base reserve custody contract binding changed');
  }));
  if(rotation&&await number(controller,'0xf4759746')!==0n)throw Error('Opening rotation custody requires reserve generation zero');
  const [reserve,fees,owed,vaultBalance,claimsBalance,supply,price,rounding,version,decimals,valuation,
   paused,blockedVault,blockedClaims]=await Promise.all([
    number(vault,'0x87313898'),number(vault,'0x26210df7'+word(usdc)),number(claims,'0xe7fa9f7d'),
    number(usdc,'0x70a08231'+word(vault)),number(usdc,'0x70a08231'+word(claims)),
    number(currency,'0x18160ddd'),number(controller,'0xd479ad24'),number(controller,'0x78f2605c'),
    number(controller,'0x1219a4e4'),number(usdc,'0x313ce567'),call(oracle,'0x57de26a4',2),
    number(usdc,'0x5c975abb'),number(usdc,'0xfe575a87'+word(vault)),number(usdc,'0xfe575a87'+word(claims)),
  ]);
  const masterUsd36=BigInt('0x'+valuation.slice(2,66));
  if(decimals!==6n||price===0n||masterUsd36===0n)throw Error('Invalid reserve denomination or priced valuation');
  const vaultDelta=vaultBalance-reserve-fees,claimsDelta=claimsBalance-owed;
  const backingUsd54=reserve*masterUsd36*10n**12n,liabilityUsd54=supply*price+rounding;
  const issuer={paused:boolean(paused),vaultBlacklisted:boolean(blockedVault),claimsBlacklisted:boolean(blockedClaims)};
  const findings:string[]=[];
  if(issuer.paused||issuer.vaultBlacklisted||issuer.claimsBlacklisted)findings.push('ISSUER_RESTRICTED');
  if(vaultDelta<0n||claimsDelta<0n)findings.push('CUSTODY_SHORTFALL');
  if(vaultDelta>0n||claimsDelta>0n)findings.push('UNASSIGNED_EXCESS');
  if(backingUsd54<liabilityUsd54)findings.push('VALUATION_SHORTFALL');
  const oracleAllowsIssuance=boolean(BigInt('0x'+valuation.slice(66)));
  if(!oracleAllowsIssuance)findings.push('ORACLE_RESTRICTED');
  return {version:String(version),decimalPlaces:6,supplyAtoms:String(supply),referencePriceUsd36:String(price),
   roundingUsd54:String(rounding),units:{customerBacking:String(reserve),companyFees:String(fees),fundedClaims:String(owed),
    vaultBalance:String(vaultBalance),claimsBalance:String(claimsBalance),vaultVariance:String(vaultDelta),claimsVariance:String(claimsDelta)},
   valuation:{masterUsd36:String(masterUsd36),bookedBackingUsd54:String(backingUsd54),
    redemptionLiabilityUsd54:String(liabilityUsd54),oracleAllowsIssuance},issuer,findings};
 };
 const [one,two]=await Promise.all([read(first),read(second)]);
 if(!one||!two||gasDigest(one)!==gasDigest(two))throw Error('Finalized Base reserve providers disagree');
 const reserve={status:one.findings.length?'RESERVE_REVIEW_REQUIRED' as const:'ONCHAIN_RESERVE_ARITHMETIC_MATCHED' as const,
  chainId:'8453',contractSetDigest:runtime.contractSetDigest,master:usdc,implementation,controller,vault,claims,currency,
  checkpoint:{blockNumber:runtime.blockNumber,blockHash:runtime.blockHash,timestamp:runtime.blockTimestamp},
  ...(rotation?{runtimeProfile:'rotation-opening' as const}:{}),
  ...one,controlLedgerReconciled:false,legalCustodyVerified:false,financialExecutionEnabled:false};
 return {runtime,reserve};
}

/** Compare the exact end-of-block on-chain observation to an isolated ledger.
 * A partial block or an older cursor cannot certify reconciliation. */
export async function reconcileLocalBaseReserveCustody(client:PoolClient,
 input:Omit<Parameters<typeof observeBaseReserveCustody>[0],'runtimeProfile'>&{deploymentId:string}){
 if(!/^[a-z][a-z0-9_-]{0,63}(?![\s\S])/.test(input.deploymentId))throw Error('Invalid exact Base reserve deployment identity');
 const {contractSetDigest,runtimeManifest,first,second,nowSeconds}=input;
 const onchain=await observeBaseReserveCustody({contractSetDigest,runtimeManifest,first,second,
  ...(nowSeconds===undefined?{}:{nowSeconds})});
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL search_path=pg_catalog");
  const owner=(await client.query(`SELECT current_database() AS db,
    current_user=session_user AND current_user='postgres' AS owner`)).rows[0];
  if(owner?.db!=='orio_base_ledger_qualification'||!owner.owner)throw Error('Reserve reconciliation requires a disposable local database');
  const state=(await client.query(`SELECT d.configuration,d.state,d.version::text,d.pending_units::text,d.company_units::text,
    d.block_number::text,d.log_index::text,b.contract_set_digest
    FROM orio_autonomous.deployments d JOIN orio_autonomous.base_import_bindings b ON b.deployment_id=d.id
    JOIN orio_autonomous.base_install_commands c ON c.deployment_id=d.id AND c.contract_set_digest=b.contract_set_digest
      AND c.activation_digest=b.activation_digest
    JOIN orio_autonomous.base_install_receipts r ON r.authorization_id=c.authorization_id
    WHERE d.id=$1 AND b.login_role='orio_base_ledger_worker'`,[input.deploymentId])).rows;
  const s=state[0],c=s?.configuration;
  if(state.length!==1||s.contract_set_digest!==input.contractSetDigest||c?.chainId!=='8453'||c.id!==input.deploymentId||
    c.master!==onchain.master||c.controller!==onchain.controller||c.vault!==onchain.vault||c.claims!==onchain.claims||c.currency!==onchain.currency)
   throw Error('Opening ledger does not have the exact installed Base reserve binding');
  if(s.block_number!==onchain.checkpoint.blockNumber||s.log_index!==lastLog)
   throw Error('Ledger is not complete at the common finalized reserve checkpoint');
  const witnesses=(await client.query(`SELECT proof FROM orio_autonomous.facts WHERE deployment_id=$1
   AND proof->>'kind'='EMPTY_RANGE' AND proof->>'throughBlock'=$2 LIMIT 2`,[c.id,s.block_number])).rows;
  if(witnesses.length!==1||witnesses[0]!.proof.blockHash!==onchain.checkpoint.blockHash)
   throw Error('Ledger final reserve checkpoint lacks the exact canonical witness');
  const snapshot=s.state,scale=(r:unknown,den:unknown,multiplier:bigint)=>{
   if(typeof r!=='string'||!units.test(r)||typeof den!=='string'||!units.test(den)||den==='0'||BigInt(r)*multiplier%BigInt(den)!==0n)
    throw Error('Ledger reserve precision is not exact');
   return String(BigInt(r)*multiplier/BigInt(den));
  };
  if(s.version!==onchain.version||snapshot.supplyAtoms!==onchain.supplyAtoms||
    snapshot.reserveMasterUnits!==onchain.units.customerBacking||s.company_units!==onchain.units.companyFees||
    s.pending_units!==onchain.units.fundedClaims||
    scale(snapshot.priceUsd36?.numerator,snapshot.priceUsd36?.denominator,1n)!==onchain.referencePriceUsd36||
    scale(snapshot.roundingUsd36?.numerator,snapshot.roundingUsd36?.denominator,10n**18n)!==onchain.roundingUsd54)
   throw Error('Ledger reserve position differs from finalized contract state');
  const asset=`erc20:8453:${usdc}`;
  const balances=Object.entries({reserve_cash:onchain.units.customerBacking,backing:onchain.units.customerBacking,
    company_cash:onchain.units.companyFees,claim_cash:onchain.units.fundedClaims})
    .map(([label,amount])=>({id:'aut_'+gasDigest([c.id,asset,label]),amount,side:label==='backing'?'credit':'debit'}));
  const books=(await client.query(`SELECT id,asset,normal_side,allow_negative,units FROM orio_ledger.balances
   WHERE id=ANY($1::text[])`,[balances.map(b=>b.id)])).rows;
  for(const expected of balances){
   const actual=books.find(b=>b.id===expected.id);
   if(actual?(actual.asset!==asset||actual.normal_side!==expected.side||actual.allow_negative!==false||actual.units!==expected.amount):
     expected.amount!=='0')throw Error('Ledger cash or backing balance differs from the verified reserve');
  }
  // Claim liabilities and the cash held to pay them are distinct postings.
  const recipients=(await client.query<{recipient:string}>(`SELECT DISTINCT a->>'recipient' AS recipient
   FROM orio_autonomous.facts f CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(f.proof->'allocations')='array' THEN f.proof->'allocations' ELSE '[]'::jsonb END) a
   WHERE f.deployment_id=$1 AND f.proof->>'kind'='1' AND a->>'payout' ~ '^[1-9][0-9]{0,77}$' LIMIT 10001`,[c.id])).rows;
  if(recipients.length>10000||recipients.some(r=>!/^0x[0-9a-f]{40}(?![\s\S])/.test(r.recipient)))
   throw Error('Funded-claim ledger exceeds the qualified or valid recipient scope');
  const claimAccounts=recipients.map(r=>'aut_'+gasDigest([c.id,asset,'claim_due:'+r.recipient]));
  const liabilities=(await client.query<{accounts:string;units:string}>(`SELECT count(*)::text AS accounts,
    coalesce(sum(units::numeric),0)::text AS units FROM orio_ledger.balances
    WHERE id=ANY($1::text[]) AND asset=$2 AND normal_side='credit' AND allow_negative=false`,[claimAccounts,asset])).rows[0];
  if(liabilities?.accounts!==String(claimAccounts.length)||liabilities.units!==onchain.units.fundedClaims)
   throw Error('Aggregate claim liabilities do not match the finalized funded claims');
  const ledger=await ControlLedger.verifySnapshot(client);
  if(!ledger.ok)throw Error('Reserve control ledger journal integrity failed');
  await client.query('ROLLBACK');
  return {status:onchain.findings.length?'LOCAL_RESERVE_REVIEW_REQUIRED' as const:'LOCAL_BASE_RESERVE_RECONCILED' as const,
   onchain,ledgerHead:ledger.head,controlLedgerReconciled:true,productionEvidence:false,legalCustodyVerified:false,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}
}
