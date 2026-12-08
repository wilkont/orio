import type {Pool,PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {autonomousConfiguration,verifyAutonomousExecution,verifyAutonomousClaim,verifyAutonomousCoverage} from './finalized-autonomous.ts';
import type {AutonomousDeployment,AutonomousReader} from './finalized-autonomous.ts';
import {initialMonetaryState} from './monetary-engine.ts';
import type {MonetaryState} from './monetary-engine.ts';
import {applyAutonomousExecution,applyAutonomousPayout} from './autonomous-accounting.ts';
import type {AutonomousJournalSink} from './autonomous-accounting.ts';
import {gasDigest} from './gas-policy.ts';
import type {Posting,Account} from './ledger.ts';
import {verifyFinalizedTokenTransfer} from './finalized-transfer.ts';
import {ChainFinalityPending,chainHash,chainObject,chainQuantity} from './chain-evidence.ts';
import {verifyActivatedBaseDeployment} from './base-settlement-observer.ts';
import type {ActivatedBaseEvidenceInput} from './base-settlement-observer.ts';
import {HttpsBaseLedgerWriterReader} from './chain-rpc.ts';
const same=(a:unknown,b:unknown)=>gasDigest(a)===gasDigest(b);
const verifiedBaseScope=Symbol('verified Base ledger scope');
const baseDb='orio_base_ledger_qualification',baseLogin='orio_base_ledger_worker';
export const hostedBaseLedgerDatabase='orio_base_ledger';
const lastLog=((1n<<256n)-1n).toString();
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
type BaseScope={proof:ReturnType<typeof gasDigest>;contractSet:string;block:string;log:string;hash:string;authorizationId?:string};
type HostedWriterReader=AutonomousReader & ActivatedBaseEvidenceInput['first'];
type WriterEvidence={authorization_id:string;activation_archive:Buffer;activation_archive_sha256:string;
 runtime_manifest:Buffer;runtime_manifest_sha256:string;first_provider:string;second_provider:string;
 database:string;login:string;effective:string;tls:boolean};
interface StateRow {configuration:AutonomousDeployment;state:MonetaryState;version:string;pending_units:string;company_units:string;block_number:string;log_index:string}
interface Position {transactionHash:string;blockNumber:string;logIndex:string;blockHash:string}
/** Trusted qualification importer. It never signs, sends or grants access.
 * Finalized two-source facts, receipt ownership, cash/claim journals and cursor commit atomically.
 * Facts must arrive in chain log order; missing transfers/distributions fail reconciliation.
 */
export class AutonomousSettlement {
 private readonly c:AutonomousDeployment;private readonly pool:Pool;private readonly first:AutonomousReader;private readonly second:AutonomousReader;
 private readonly functions:'import_'|'base_import_'|null;
 private baseScope?:BaseScope;
 constructor(pool:Pool,first:AutonomousReader,second:AutonomousReader,input:AutonomousDeployment,access:'maintenance'|'scoped'|typeof verifiedBaseScope='maintenance'){
  this.pool=pool;this.first=first;this.second=second;this.c=autonomousConfiguration(input);
  this.functions=access===verifiedBaseScope?'base_import_':access==='scoped'?'import_':null;
  if(this.c.chainId==='8453'&&access!==verifiedBaseScope)throw Error('Autonomous mainnet database writes are disabled');
  if(access==='scoped'&&this.c.chainId!=='84532')throw Error('Scoped autonomous import requires Base Sepolia');
 }
 /** Rehearse the production proof/accounting path without granting any hosted write access. */
 static async forLocalBaseRehearsal(pool:Pool,input:ActivatedBaseEvidenceInput&{first:AutonomousReader;second:AutonomousReader}){
  const url=new URL(pool.options.connectionString??'about:blank');
  if(url.protocol!=='postgresql:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/'+baseDb||
    url.username!==baseLogin||url.search||url.hash||process.env.ORIO_TEST_DATABASE_URL===undefined)
   throw Error('Base settlement rehearsal requires the disposable loopback database and scoped login');
  const testUrl=new URL(process.env.ORIO_TEST_DATABASE_URL);
  if(testUrl.hostname!==url.hostname||testUrl.port!==url.port||testUrl.pathname!=='/orio_test')
   throw Error('Unexpected isolated test harness database identity');
  const {first,second}=input;
  const verified=await verifyActivatedBaseDeployment({...input,first,second});
  const role=new AutonomousSettlement(pool,first,second,verified.configuration,verifiedBaseScope);
  role.baseScope={contractSet:verified.runtime.contractSetDigest,proof:gasDigest(verified.activation),
   block:verified.activation.blockNumber,log:verified.activation.logIndex,hash:verified.activation.blockHash};
  await role.cursor(); // Check the immutable role/release fence and canonical starting point.
  return role;
 }

 /** Bind a production writer to the exact session and immutable SQL evidence before reading chain data. */
 static async forHostedBaseWriter(pool:Pool,authorizationId:string,
   reader:(host:string)=>HostedWriterReader=host=>new HttpsBaseLedgerWriterReader({sourceId:host,endpoint:`https://${host}/`})){
  if(!/^[a-f0-9]{64}(?![\s\S])/.test(authorizationId)||authorizationId==='0'.repeat(64))throw Error('Invalid Base writer authorization');
  const result=await pool.query<WriterEvidence>(`SELECT s.*, current_database() AS database,
   session_user AS login,current_user AS effective,
   coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls
   FROM orio_autonomous.base_writer_scope() s WHERE s.authorization_id=$1`,[authorizationId]);
  const row=result.rows[0];
  if(result.rowCount!==1||!row||row.authorization_id!==authorizationId||row.database!==hostedBaseLedgerDatabase||
     row.login!==baseLogin||row.effective!==baseLogin||row.tls!==true||
     !Buffer.isBuffer(row.activation_archive)||!row.activation_archive.length||row.activation_archive.length>1_048_576||
     sha(row.activation_archive)!==row.activation_archive_sha256||!Buffer.isBuffer(row.runtime_manifest)||
     !row.runtime_manifest.length||row.runtime_manifest.length>65_536||sha(row.runtime_manifest)!==row.runtime_manifest_sha256)
   throw Error('Base writer session or release evidence did not verify');
  const hosts=[row.first_provider,row.second_provider];
  if(hosts.some(host=>typeof host!=='string'||!(/^[a-z0-9](?:[a-z0-9.-]{0,125}[a-z0-9])?(?![\s\S])/).test(host)||
     !host.includes('.')||new URL(`https://${host}/`).hostname!==host)||hosts[0]===hosts[1])
   throw Error('Two distinct approved Base writer DNS identities required');
  const archive=chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(row.activation_archive)));
  if(Object.keys(archive).sort().join(',')!=='activation,contractSetDigest,deployment'||archive.contractSetDigest!==row.runtime_manifest_sha256)
   throw Error('Base writer archive and release manifest differ');
  const first=reader(row.first_provider),second=reader(row.second_provider);
  if(first.sourceId!==row.first_provider||second.sourceId!==row.second_provider)throw Error('Base writer provider identity differs');
  const verified=await verifyActivatedBaseDeployment({deployment:archive.deployment as AutonomousDeployment,
   activation:archive.activation as ActivatedBaseEvidenceInput['activation'],contractSetDigest:row.runtime_manifest_sha256,
   runtimeManifest:row.runtime_manifest,first,second});
  const target=new AutonomousSettlement(pool,first,second,verified.configuration,verifiedBaseScope);
  target.baseScope={contractSet:verified.runtime.contractSetDigest,proof:gasDigest(verified.activation),authorizationId,
   block:verified.activation.blockNumber,log:verified.activation.logIndex,hash:verified.activation.blockHash};
  await target.cursor();
  return {target,first,second,deployment:verified.configuration};
 }
 private async checkBaseAnchor(client:Pool|PoolClient,row:Pick<StateRow,'block_number'|'log_index'>){
  const b=this.baseScope;if(!b)return;
  const hosted=b.authorizationId!==undefined;
  const identity=(await client.query<{database:string;login:string;effective:string;deployment_id:string;contract_set_digest:string;activation_digest:string;tls:boolean;approved:boolean}>(
   `SELECT current_database() AS database,session_user AS login,current_user AS effective,b.*,
     coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
     ${hosted?'EXISTS(SELECT FROM orio_autonomous.base_writer_scope() s WHERE s.authorization_id=$1)':'false'} AS approved
     FROM orio_autonomous.base_release_binding() b`,hosted?[b.authorizationId]:[])).rows[0];
  if(identity?.database!==(hosted?hostedBaseLedgerDatabase:baseDb)||identity.login!==baseLogin||identity.effective!==baseLogin||
    hosted&&(identity.tls!==true||identity.approved!==true)||
    identity.deployment_id!==this.c.id||identity.contract_set_digest!==b.contractSet||identity.activation_digest!==b.proof)
   throw Error('Unexpected Base ledger login or release binding');
  const height=BigInt(row.block_number),log=BigInt(row.log_index);
  if(height<BigInt(b.block)||height===BigInt(b.block)&&log<BigInt(b.log))
   throw Error('Base rehearsal cursor precedes verified activation');
  let expected=b.hash;
  if(row.block_number!==b.block||row.log_index!==b.log){
   const witnesses=(await client.query<{hash:string}>(`SELECT proof->>'blockHash' AS hash FROM orio_autonomous.facts
    WHERE deployment_id=$1 AND ((proof->>'blockNumber'=$2 AND coalesce(
      proof->>'checkpointLogIndex',proof->>'logIndex')=$3) OR
      (proof->>'kind'='EMPTY_RANGE' AND proof->>'throughBlock'=$2 AND $3=$4)) LIMIT 2`,
    [this.c.id,row.block_number,row.log_index,lastLog])).rows;
   if(witnesses.length!==1)throw Error('Base rehearsal cursor lacks a unique receipt witness');
   expected=chainHash(witnesses[0]!.hash);
  }
  await Promise.all([this.first,this.second].map(async source=>{
   if(chainQuantity(await source.request('eth_chainId',[]))!==8453n)throw Error('Base rehearsal source chain changed');
   const final=chainObject(await source.request('eth_getBlockByNumber',['finalized',false]));
   if(chainQuantity(final.number)<height)throw new ChainFinalityPending('Base rehearsal cursor is not finalized');
   const anchor=chainObject(await source.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
   if(chainQuantity(anchor.number)!==height||chainHash(anchor.hash)!==expected||
      chainQuantity(final.number)===height&&chainHash(final.hash)!==expected)
    throw Error('Base rehearsal durable cursor no longer canonical');
  }));
 }
 async initialize(){
  if(this.functions)throw Error('Scoped importer cannot initialize a deployment');
  const state=initialMonetaryState(`erc20:${this.c.chainId}:${this.c.master}`,'autonomous:fixed-master',this.c.masterDecimals);
  await this.pool.query('INSERT INTO orio_autonomous.deployments(id,configuration,state,block_number) VALUES($1,$2::jsonb,$3::jsonb,$4) ON CONFLICT DO NOTHING',[this.c.id,JSON.stringify(this.c),JSON.stringify(state),this.c.deploymentBlock]);
  const row=(await this.pool.query<{configuration:AutonomousDeployment}>('SELECT configuration FROM orio_autonomous.deployments WHERE id=$1',[this.c.id])).rows[0];
  if(!same(row?.configuration,this.c))throw Error('Autonomous configuration conflict');
 }
 async cursor(){
  const row=(await this.pool.query<StateRow>('SELECT configuration,block_number::text,log_index::text FROM orio_autonomous.deployments WHERE id=$1',[this.c.id])).rows[0];
  if(!row||!same(row.configuration,this.c))throw Error('Unknown or changed autonomous deployment');
  await this.checkBaseAnchor(this.pool,row);
  return {blockNumber:row.block_number,logIndex:row.log_index};
 }
 private ref(tx:string,index:string){return `eip155:${this.c.chainId}/tx:${tx}/log:${index}`;}
 private async claim(client:PoolClient,ref:string,empty=false){
  if(this.functions)await client.query(`SELECT orio_autonomous.${this.functions}claim($1)`,[ref]);
  else await client.query('INSERT INTO orio_settlement.receipt_claims VALUES($1,$2,$3)',[ref,'monetary',(empty?'autonomous-empty:':'autonomous:')+this.c.id]);
 }
 private async record(client:PoolClient,ref:string,fact:unknown,sequence:string|null){
  if(this.functions)await client.query(`SELECT orio_autonomous.${this.functions}fact($1,$2::jsonb,$3::bigint)`,[ref,JSON.stringify(fact),sequence]);
  else await client.query('INSERT INTO orio_autonomous.facts VALUES($1,$2,$3::jsonb,$4)',[ref,this.c.id,JSON.stringify(fact),sequence]);
 }
 private async apply(proof:Position,indices:string[],fact:unknown,transition:(row:StateRow,post:AutonomousJournalSink)=>StateRow,committedOnly=false){
  const client=await this.pool.connect(),ref=this.ref(proof.transactionHash,proof.logIndex);
  try{
   await client.query('BEGIN');
   const row=(await client.query<StateRow>('SELECT configuration,state,version::text,pending_units::text,company_units::text,block_number::text,log_index::text FROM orio_autonomous.deployments WHERE id=$1 FOR UPDATE',[this.c.id])).rows[0];
   if(!row||!same(row.configuration,this.c))throw Error('Unknown or changed autonomous deployment');
   await this.checkBaseAnchor(client,row);
   if(committedOnly&&(row.block_number!==proof.blockNumber||row.log_index!==proof.logIndex))
    throw Error('Committed payout journal required at the current cursor');
   const prior=(await client.query<{proof:unknown;journal_sequence:string|null}>('SELECT proof,journal_sequence::text FROM orio_autonomous.facts WHERE external_ref=$1 AND deployment_id=$2',[ref,this.c.id])).rows[0];
   if(prior){
    if(!same(prior.proof,fact)||committedOnly&&prior.journal_sequence===null)throw Error('Autonomous replay conflict');
    await client.query('COMMIT');return prior.journal_sequence;
   }
   if(committedOnly)throw Error('Committed payout journal required for replay probe');
   if(BigInt(proof.blockNumber)<BigInt(row.block_number)||BigInt(proof.blockNumber)===BigInt(row.block_number)&&BigInt(proof.logIndex)<=BigInt(row.log_index))throw Error('Autonomous history is out of order');
   await verifyAutonomousCoverage(this.first,this.second,this.c,row,proof,indices);
   const accounts=new Map<string,Account & {label:string}>(),amounts=new Map<string,bigint>();
   const post=(label:string,token:boolean|'USD54_MONETARY_MEMO',normal:'debit'|'credit',side:'debit'|'credit',units:bigint)=>{
    if(units===0n)return;if(units<0n)throw Error('Negative autonomous posting');
    const asset=typeof token==='string'?token:`erc20:${this.c.chainId}:${token?this.c.currency:this.c.master}`,id='aut_'+gasDigest([this.c.id,asset,label]);
    accounts.set(id,{id,asset,normalSide:normal,allowNegative:false,label});amounts.set(id,(amounts.get(id)??0n)+(side==='debit'?units:-units));
   };
   const next=transition(row,post);
   for(const index of new Set(indices))await this.claim(client,this.ref(proof.transactionHash,index));
   for(const a of accounts.values()){
    if(this.functions)await client.query(`SELECT orio_autonomous.${this.functions}account($1,$2,$3,$4)`,[a.id,a.asset,a.label,a.normalSide]);
    else await client.query('SELECT orio_ledger.create_account($1,$2,$3,$4)',[a.id,a.asset,a.normalSide,false]);
   }
   const postings:Posting[]=[...amounts].filter(([,n])=>n!==0n).map(([accountId,n])=>({accountId,side:n>0n?'debit':'credit',units:String(n>0n?n:-n)}));
   // Preserve the existing journal identity for small events and the first
   // journal of a split event. Each asset is independently balanced.
   const groups = new Map<string, Posting[]>();
   if (postings.length > 128) {
    for (const posting of postings) {
     const asset = accounts.get(posting.accountId)!.asset;
     const group = groups.get(asset) ?? [];
     group.push(posting);
     groups.set(asset, group);
    }
   }
   const journals = postings.length <= 128 ? [postings] : [...groups.keys()].sort().map(asset => groups.get(asset)!);
   let sequence: string | null = null;
   for (const [index, journal] of journals.entries()) {
    if (!journal.length) continue;
    const journalRef = index === 0 ? ref : `${ref}/part:${index + 1}`;
    const result = this.functions
     ? await client.query<{sequence:string}>(`SELECT orio_autonomous.${this.functions}journal($1,$2::jsonb) AS sequence`,[journalRef,JSON.stringify(journal)])
     : await client.query<{sequence:string}>('SELECT sequence::text FROM orio_ledger.post_journal($1,$2,$3,$4::jsonb)',
     ['autonomous:'+journalRef,journalRef,'Finalized autonomous reserve, token and funded-claim accounting',JSON.stringify(journal)]);
    sequence ??= result.rows[0]!.sequence;
   }
   for(const [label,units] of [['reserve_cash',next.state.reserveMasterUnits],['company_cash',next.company_units],['claim_cash',next.pending_units]]){
    const id='aut_'+gasDigest([this.c.id,`erc20:${this.c.chainId}:${this.c.master}`,label]);
    const query=this.functions?`SELECT orio_autonomous.${this.functions}balance($1) AS units`:'SELECT units::text FROM orio_ledger.balances WHERE id=$1';
    const actual=(await client.query<{units:string}>(query,[id])).rows[0]?.units??'0';
    if(actual!==units)throw Error('Unreconciled autonomous cash');
   }
   await this.record(client,ref,fact,sequence);
   await client.query('UPDATE orio_autonomous.deployments SET state=$2::jsonb,version=$3,pending_units=$4,company_units=$5,block_number=$6,log_index=$7 WHERE id=$1',
    [this.c.id,JSON.stringify(next.state),next.version,next.pending_units,next.company_units,proof.blockNumber,proof.logIndex]);
   await client.query('COMMIT');return sequence;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 async importExecution(transactionHash:string,checkpointLogIndex:string){
  const p=await verifyAutonomousExecution(this.first,this.second,this.c,transactionHash,checkpointLogIndex);
  return this.apply({...p,logIndex:p.checkpointLogIndex},p.receiptIndexes,p,(row,post)=>{
   return applyAutonomousExecution(row,p,post,new Date().toISOString());
  });
 }
 async importClaim(transactionHash:string,logIndex:string,committedOnly=false){
  const p=await verifyAutonomousClaim(this.first,this.second,this.c,transactionHash,logIndex);
  return this.apply(p,[p.logIndex,p.transferLogIndex],p,(row,post)=>{
   return applyAutonomousPayout(row,p.units,p.recipient,post);
  },committedOnly);
 }
 async importTransfer(input:{transactionHash:string;logIndex:string;senderAddress:string;recipientAddress:string;units:string}){
  const request=structuredClone(input);
  const p=await verifyFinalizedTokenTransfer(this.first,this.second,{...request,chainId:this.c.chainId,tokenAddress:this.c.currency});
  if([p.senderAddress,p.recipientAddress].includes('0x'+'0'.repeat(40)))throw Error('Mint and burn require monetary settlement');
  const position={...p,transactionHash:request.transactionHash.toLowerCase(),logIndex:request.logIndex};
  return this.apply(position,[request.logIndex],this.baseScope?position:p,(row,post)=>{
   const n=BigInt(p.units);post('wallet:'+p.senderAddress,true,'credit','debit',n);post('wallet:'+p.recipientAddress,true,'credit','credit',n);return row;
  });
 }
 /** Progress across a quiet finalized interval without inventing or skipping financial facts. */
 async advanceEmptyHistory(throughBlock:string){
  if(typeof throughBlock!=='string'||!/^(0|[1-9][0-9]{0,77})$/.test(throughBlock))throw Error('Invalid history catch-up block');
  const end=BigInt(throughBlock),client=await this.pool.connect(),ref=`eip155:${this.c.chainId}/autonomous:${this.c.id}/empty-through:${throughBlock}`;
  const lastIndex=lastLog;
  try{
   await client.query('BEGIN');
   const row=(await client.query<StateRow>('SELECT configuration,state,version::text,pending_units::text,company_units::text,block_number::text,log_index::text FROM orio_autonomous.deployments WHERE id=$1 FOR UPDATE',[this.c.id])).rows[0];
   if(!row||!same(row.configuration,this.c))throw Error('Unknown or changed autonomous deployment');
   await this.checkBaseAnchor(client,row);
   if((await client.query('SELECT 1 FROM orio_autonomous.facts WHERE external_ref=$1',[ref])).rowCount){await client.query('COMMIT');return;}
   if(end<BigInt(row.block_number)||end===BigInt(row.block_number)&&row.log_index===lastIndex)throw Error('History catch-up is out of order');
   const read=async(source:AutonomousReader)=>{
    if(chainQuantity(await source.request('eth_chainId',[])).toString()!==this.c.chainId)throw Error('History chain mismatch');
    const final=chainObject(await source.request('eth_getBlockByNumber',['finalized',false]));
    if(chainQuantity(final.number)<end)throw new ChainFinalityPending('History interval is not finalized');
    const block=chainObject(await source.request('eth_getBlockByNumber',['0x'+end.toString(16),false]));
    if(chainQuantity(block.number)!==end||chainQuantity(final.number)===end&&chainHash(final.hash)!==chainHash(block.hash))throw Error('History block mismatch');return chainHash(block.hash);
   };
   const [a,b]=await Promise.all([read(this.first),read(this.second)]);if(a!==b)throw Error('History canonical sources disagree');
   await verifyAutonomousCoverage(this.first,this.second,this.c,row,{blockNumber:throughBlock,logIndex:lastIndex,transactionHash:'0x'+'0'.repeat(64)},null);
   const proof={kind:'EMPTY_RANGE',fromBlock:row.block_number,afterLog:row.log_index,throughBlock,blockHash:a};
   await this.claim(client,ref,true);
   await this.record(client,ref,proof,null);
   await client.query('UPDATE orio_autonomous.deployments SET block_number=$2,log_index=$3 WHERE id=$1',[this.c.id,throughBlock,lastIndex]);
   await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
}
