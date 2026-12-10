import { createHash } from 'node:crypto';
import { HttpsBaseLedgerWriterReader,HttpsBaseWalletOperationHistoryReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { chainHash,chainObject,chainQuantity } from '../../services/control-foundation/src/chain-evidence.ts';
import { dispatchGrantsQuery,dispatchIdentityQuery,verifyDispatchIdentity } from '../../services/control-foundation/src/base-wallet-dispatch-access.ts';
import { readHostedBaseWalletAdmissionArchive } from './base-wallet-live-admission.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const canaryPayload=Buffer.from('{"schemaVersion":1,"purpose":"ORIO_WALLET_GAS_ARCHIVE_READBACK"}\n');
const searchHash='0x'+sha('ORIO-WALLET-GAS-READBACK-NO-OPERATION/v1');
const versionArnPattern=/^arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-(approval|stage)-prod:[1-9][0-9]{0,11}(?![\s\S])/;
const readbackGrantsQuery=`SELECT
  has_function_privilege(current_user,'orio_gas.read_hosted_base_wallet_settlement_quote(jsonb)','EXECUTE') AS quote,
  has_function_privilege(current_user,'orio_gas.stage_hosted_wallet_close(jsonb)','EXECUTE') AS stage,
  has_function_privilege(current_user,'orio_gas.apply_hosted_wallet_close(text)','EXECUTE') AS post,
  has_function_privilege(current_user,'orio_gas.apply_bound_base_close(text)','EXECUTE') AS direct_post,
  EXISTS(SELECT FROM (VALUES ('orio_gas','base_close_commands'),('orio_gas','hosted_wallet_close_evidence'),
   ('orio_gas','closures'),('orio_ledger','journals')) AS t(schema_name,table_name)
   LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=t.schema_name
   LEFT JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=t.table_name
   WHERE c.oid IS NULL
      OR has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) AS direct_close_access,
  current_setting('transaction_read_only')='on' AS read_only`;

export function walletGasArchiveReadbackCanary(){
 return {bytes:Buffer.from(canaryPayload),reference:{sha256:sha(canaryPayload),bytes:canaryPayload.length}};
}

async function inspectLedger(connect){
 const client=await connect();
 try{
  await client.query('BEGIN READ ONLY');
  const {rows:[identity]}=await client.query(dispatchIdentityQuery);
  verifyDispatchIdentity(identity,'orio_base_wallet_dispatch_reader');
  const {rows:[dispatch]}=await client.query(dispatchGrantsQuery);
  const {rows:[gas]}=await client.query(readbackGrantsQuery);
  if(dispatch?.read_attempt!==true||dispatch.claim!==false||dispatch.bind!==false||dispatch.elevated!==false||
     dispatch.direct_table_access!==false||dispatch.create_schema_objects!==false||
     gas?.quote!==true||gas.read_only!==true||gas.stage!==false||gas.post!==false||gas.direct_post!==false||gas.direct_close_access!==false)
   throw Error('Unexpected read-only wallet gas database scope');
 }finally{
  try{await client.query('ROLLBACK');}finally{client.release();}
 }
}

async function inspectProviders(settings,fetchImplementation,clock){
 const readers=settings.map(config=>new HttpsBaseLedgerWriterReader(config,fetchImplementation));
 const checkpoint=async(reader,tag)=>{
  const response=chainObject(await reader.request('eth_getBlockByNumber',[tag,false]));
  return {height:chainQuantity(response.number),hash:chainHash(response.hash),timestamp:chainQuantity(response.timestamp)};
 };
 const heads=await Promise.all(readers.map(async reader=>{
  if(chainQuantity(await reader.request('eth_chainId',[]))!==8453n)throw Error('Wallet gas readback requires Base mainnet');
  return checkpoint(reader,'finalized');
 }));
 const height=heads[0].height<heads[1].height?heads[0].height:heads[1].height;
 const [a,b]=await Promise.all(readers.map(reader=>checkpoint(reader,'0x'+height.toString(16))));
 const time=clock();
 if(height<=0n||a.height!==height||b.height!==height||a.hash!==b.hash||a.timestamp!==b.timestamp||
    heads.some(head=>head.height===height&&(head.hash!==a.hash||head.timestamp!==a.timestamp))||
    !Number.isSafeInteger(time)||time<=0||a.timestamp<=0n||a.timestamp*1000n>BigInt(time)||BigInt(time)-a.timestamp*1000n>3_600_000n)
  throw Error('Base readers lack a common fresh finalized block');

 const histories=await Promise.all(settings.map(config=>
  new HttpsBaseWalletOperationHistoryReader(config,searchHash,fetchImplementation).logs(height,height)));
 if(histories.some(value=>!Array.isArray(value)||value.length!==0))throw Error('Unexpected wallet history canary result');
 return {blockNumber:height.toString(),blockHash:a.hash};
}

/** Diagnostic capability for a published private workload. It accepts no
 * transaction, customer proof, caller-selected provider, or signing request. */
export function createWalletGasReadbackHandler(configuration,{connectRead,archiveClient,fetchImplementation,clock=Date.now}){
 const {versionArn,archiveScope,canary,first,second}=structuredClone(configuration);
 if(!versionArnPattern.test(versionArn)||canary?.sha256!==sha(canaryPayload)||canary?.bytes!==canaryPayload.length||
    typeof canary.versionId!=='string'||canary.versionId==='null'||
    !/^[a-zA-Z0-9._~+/=-]{1,1024}(?![\s\S])/.test(canary.versionId)||
    first?.sourceId!==archiveScope?.firstProvider||second?.sourceId!==archiveScope?.secondProvider||
    first.sourceId===second.sourceId||new URL(first.endpoint).hostname===new URL(second.endpoint).hostname)
  throw Error('Invalid wallet gas readback scope');
 return async(event,context)=>{
  if(context?.invokedFunctionArn!==versionArn||!event||Object.getPrototypeOf(event)!==Object.prototype||
     Reflect.ownKeys(event).length!==1||!Object.hasOwn(event,'action')||event.action!=='check-wallet-gas-readback')
   return {ok:false,error:'WALLET_GAS_READBACK_REJECTED'};
  const [ledger,rpc,archive]=await Promise.allSettled([
   inspectLedger(connectRead),
   inspectProviders([first,second],fetchImplementation,clock),
   (async()=>{
    const bytes=await readHostedBaseWalletAdmissionArchive(canary,archiveScope,{client:archiveClient});
    try{if(!bytes.equals(canaryPayload))throw Error('Wallet gas archive readback canary differs');}
    finally{bytes.fill(0);}
   })(),
  ]);
  const checks={ledger:ledger.status==='fulfilled',rpc:rpc.status==='fulfilled',archive:archive.status==='fulfilled'};
  if(!checks.ledger||!checks.rpc||!checks.archive)return {ok:false,error:'WALLET_GAS_READBACK_FAILED',checks};
  return {ok:true,status:'PRIVATE_WALLET_GAS_READBACK_VERIFIED',checks,checkpoint:rpc.value,financialExecutionEnabled:false};
 };
}
