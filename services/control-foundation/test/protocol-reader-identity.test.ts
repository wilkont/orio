import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {ProtocolReader} from '../src/protocol-api.ts';
import {createMetadataLambda} from '../src/metadata-lambda.ts';
import {observeMetadataReaderGrants} from '../scripts/verify-metadata-reader-grants.ts';
const rootUrl=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank');
if(!['127.0.0.1','localhost'].includes(rootUrl.hostname)||rootUrl.pathname!=='/orio_test')throw new Error('Use isolated local PostgreSQL');
async function fixture(run:(root:Pool,service:Pool,names:{database:string;reader:string;delegate:string})=>Promise<void>){
 const suffix=randomUUID().replaceAll('-',''),database='orio_test_metadata_'+suffix,reader='orio_reader_'+suffix,delegate='orio_delegate_'+suffix,runtime='orio_reader_rt_'+suffix;
 const admin=new Pool({connectionString:rootUrl.href});let root:Pool|undefined,service:Pool|undefined;
 try{
  await admin.query('CREATE DATABASE '+database);const url=new URL(rootUrl);url.pathname='/'+database;root=new Pool({connectionString:url.href});
  for(const file of ['001_ledger.sql','002_master_registry.sql'])await root.query((await readFile(new URL('../migrations/'+file,import.meta.url),'utf8')).replaceAll('orio_ledger_runtime',runtime));
  await root.query("CREATE ROLE "+reader+" LOGIN NOINHERIT PASSWORD 'orio-local-reader-only'");
  await root.query('CREATE ROLE '+delegate+' NOLOGIN');
  await root.query('GRANT USAGE ON SCHEMA orio_master TO '+reader);
  await root.query('GRANT SELECT ON orio_master.assets,orio_master.elections,orio_master.current_election TO '+reader);
  url.username=reader;url.password='orio-local-reader-only';service=new Pool({connectionString:url.href});
  await run(root,service,{database,reader,delegate});
 }finally{
  if(service)await service.end();if(root)await root.end();await admin.query('DROP DATABASE IF EXISTS '+database);
  for(const role of [reader,delegate,runtime])await admin.query('DROP ROLE IF EXISTS '+role);await admin.end();
 }
}
const paused={electionId:null,state:'DEPOSIT_PAUSED',asset:null};
test('unrelated PUBLIC customer tables and functions cannot be exposed through the reader',async()=>fixture(async(root,service,{reader})=>{
 const protocol=new ProtocolReader(service);
 await root.query('CREATE SCHEMA customer_data; CREATE TABLE customer_data.records(id integer); GRANT USAGE ON SCHEMA customer_data TO PUBLIC; GRANT SELECT ON customer_data.records TO PUBLIC');
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE SELECT ON customer_data.records FROM PUBLIC');
 assert.deepEqual(await protocol.master(),paused);
 await root.query('GRANT SELECT(id) ON customer_data.records TO PUBLIC');
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE SELECT(id) ON customer_data.records FROM PUBLIC');
 assert.deepEqual(await protocol.master(),paused);
 await root.query('CREATE FUNCTION customer_data.leak() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$');
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE EXECUTE ON FUNCTION customer_data.leak() FROM PUBLIC');
 assert.deepEqual(await protocol.master(),paused);
 await root.query('GRANT CREATE ON SCHEMA customer_data TO '+reader);
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
}));
test('latent server file and operating-system execution roles are rejected',async()=>fixture(async(root,service,{reader})=>{
 for(const role of ['pg_read_server_files','pg_write_server_files','pg_execute_server_program']){
  await root.query('GRANT '+role+' TO '+reader);
  await assert.rejects(new ProtocolReader(service).master(),/not sufficiently restricted/);
  await root.query('REVOKE '+role+' FROM '+reader);
 }
 assert.deepEqual(await new ProtocolReader(service).master(),paused);
}));
test('table maintenance grants are rejected even when held only by a reachable role',async(t)=>fixture(async(root,service,{reader,delegate})=>{
 const version=await root.query<{server_version_num:string}>('SHOW server_version_num');
 if(Number(version.rows[0]?.server_version_num)<170000){t.skip('MAINTAIN is available on PostgreSQL 17 and later');return;}
 const protocol=new ProtocolReader(service);
 await root.query('GRANT MAINTAIN ON orio_master.assets TO '+delegate+'; GRANT '+delegate+' TO '+reader);
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE MAINTAIN ON orio_master.assets FROM '+delegate);
 assert.deepEqual(await protocol.master(),paused);
}));
test('relation ownership is rejected even after ordinary privileges are revoked',async()=>fixture(async(root,service,{reader})=>{
 const protocol=new ProtocolReader(service);
 await root.query('CREATE TABLE orio_master.synthetic_owned(id integer); ALTER TABLE orio_master.synthetic_owned OWNER TO '+reader
  +'; REVOKE ALL ON orio_master.synthetic_owned FROM '+reader);
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('ALTER TABLE orio_master.synthetic_owned OWNER TO postgres');
 assert.deepEqual(await protocol.master(),paused);
}));
test('execution granted on an application aggregate is rejected',async()=>fixture(async(root,service)=>{
 const protocol=new ProtocolReader(service);
 await root.query('CREATE AGGREGATE orio_master.synthetic_count(integer) (SFUNC=pg_catalog.int4pl, STYPE=integer, INITCOND=0)');
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE EXECUTE ON FUNCTION orio_master.synthetic_count(integer) FROM PUBLIC');
 assert.deepEqual(await protocol.master(),paused);
}));
test('Lambda startup rejects excess metadata authority and retries qualification after revocation',async()=>fixture(async(root,service)=>{
 const protocol=new ProtocolReader(service);
 const lambda=createMetadataLambda(protocol,()=>protocol.ensureQualified());
 const event=(rawPath:string)=>({version:'2.0',rawPath,rawQueryString:'',requestContext:{http:{method:'GET'}}});
 await root.query('CREATE AGGREGATE orio_master.synthetic_count(integer) (SFUNC=pg_catalog.int4pl, STYPE=integer, INITCOND=0)');
 assert.equal((await lambda(event('/health'))).statusCode,503);
 await root.query('REVOKE EXECUTE ON FUNCTION orio_master.synthetic_count(integer) FROM PUBLIC');
 assert.equal((await lambda(event('/health'))).statusCode,200);
 await root.query('GRANT EXECUTE ON FUNCTION orio_master.synthetic_count(integer) TO PUBLIC');
 const blocked=await lambda(event('/v1/protocol/master'));
 assert.equal(blocked.statusCode,503);
 assert.deepEqual(JSON.parse(blocked.body),{error:'protocol_state_unavailable'});
}));
test('dedicated registry reader works and privilege changes are rechecked on every request',async()=>fixture(async(root,service,{reader})=>{
 const protocol=new ProtocolReader(service);assert.deepEqual(await protocol.master(),paused);
 await root.query('GRANT USAGE ON SCHEMA orio_ledger TO '+reader);await root.query('GRANT SELECT ON orio_ledger.journals TO '+reader);
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE SELECT ON orio_ledger.journals FROM '+reader);await root.query('REVOKE USAGE ON SCHEMA orio_ledger FROM '+reader);
 assert.deepEqual(await protocol.master(),paused);
 await root.query('GRANT EXECUTE ON FUNCTION orio_master.activate(text,text,text,text,text) TO '+reader);
 await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('REVOKE EXECUTE ON FUNCTION orio_master.activate(text,text,text,text,text) FROM '+reader);
 await root.query('REVOKE SELECT ON orio_master.assets FROM '+reader);await assert.rejects(protocol.master(),/not sufficiently restricted/);
 await root.query('GRANT SELECT ON orio_master.assets TO '+reader);assert.deepEqual(await protocol.master(),paused);
}));
test('NOINHERIT membership cannot hide a latent privileged role',async()=>fixture(async(root,service,{reader,delegate})=>{
 await root.query('GRANT USAGE ON SCHEMA orio_ledger TO '+delegate);await root.query('GRANT SELECT ON orio_ledger.journals TO '+delegate);
 await root.query('GRANT '+delegate+' TO '+reader);
 const oid=(await root.query("SELECT 'orio_ledger.journals'::regclass::oid AS oid")).rows[0].oid;
 assert.equal((await service.query('SELECT has_table_privilege(current_user,$1::oid,\'SELECT\') AS allowed',[oid])).rows[0].allowed,false);
 await assert.rejects(new ProtocolReader(service).master(),/not sufficiently restricted/);
 await root.query('REVOKE '+delegate+' FROM '+reader);assert.deepEqual(await new ProtocolReader(service).master(),paused);
}));
test('database/schema owners and a privileged session masked by SET ROLE cannot serve metadata',async()=>fixture(async(root,service,{database,reader})=>{
 await assert.rejects(new ProtocolReader(root).master(),/not sufficiently restricted/);
 const url=new URL(rootUrl);url.pathname='/'+database;const masked=new Pool({connectionString:url.href,options:'-c role='+reader});
 try{await assert.rejects(new ProtocolReader(masked).master(),/not sufficiently restricted/);}finally{await masked.end();}
 await root.query('ALTER SCHEMA orio_master OWNER TO '+reader);await assert.rejects(new ProtocolReader(service).master(),/not sufficiently restricted/);
 await root.query('ALTER SCHEMA orio_master OWNER TO postgres');await root.query('GRANT USAGE ON SCHEMA orio_master TO '+reader);assert.deepEqual(await new ProtocolReader(service).master(),paused);
 await root.query('ALTER DATABASE '+database+' OWNER TO '+reader);await assert.rejects(new ProtocolReader(service).master(),/not sufficiently restricted/);
}));
/** The isolated container has no TLS. This wrapper reports only the pg_stat_ssl
 * result as active; identity, primary, read-only state and grants stay real. */
function tlsTerminatedFixture(pool:Pool,failRollback=false){
 const log={queries:[] as string[],released:[] as (boolean|undefined)[]};
 const wrapped={connect:async()=>{
  const client=await pool.connect();
  return {
   query:async(text:string,values?:unknown[])=>{
    log.queries.push(text);
    const result=await client.query(text,values);
    const row=result.rows[0];
    if(row&&typeof row==='object'&&'tls_active' in row)row.tls_active=true;
    if(failRollback&&text==='ROLLBACK')throw new Error('synthetic rollback failure');
    return result;
   },
   release:(discard?:boolean)=>{log.released.push(discard);client.release(discard);},
  };
 }};
 return {pool:wrapped as unknown as Pool,log};
}
test('effective-grant readback runs the exact reader guard in a rolled-back read-only snapshot',async()=>fixture(async(root,service,{database,reader,delegate})=>{
 const refused={message:'Metadata reader grant observation failed'};
 const expected={database,user:reader};
 await assert.rejects(observeMetadataReaderGrants(service,expected),refused);
 const observed=tlsTerminatedFixture(service);
 assert.deepEqual(await observeMetadataReaderGrants(observed.pool,expected),{
  currentDatabaseMatchesPinned:true,currentUserMatchesPinned:true,sessionUserMatchesPinned:true,tlsActive:true,
  primaryServer:true,transactionReadOnly:true,repeatableReadSnapshot:true,metadataReaderAuthorityGuard:'PASSED'});
 assert.deepEqual(observed.log.queries.slice(0,2),['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY','SET LOCAL search_path=pg_catalog']);
 assert.equal(observed.log.queries.at(-1),'ROLLBACK');
 assert.equal(observed.log.queries.some(text=>/\bCOMMIT\b|\b(?:FROM|JOIN)\s+orio_/i.test(text)),false);
 assert.deepEqual(observed.log.released,[false]);
 assert.equal((await service.query("SELECT current_setting('transaction_read_only') AS value")).rows[0].value,'off');
 for(const mismatch of [{database,user:delegate},{database:'orio_control',user:reader},{database,user:'x; SELECT 1'}]){
  const attempt=tlsTerminatedFixture(service);
  await assert.rejects(observeMetadataReaderGrants(attempt.pool,mismatch),refused);
  assert.ok(attempt.log.queries.every(text=>!/allowed/.test(text)),'authority guard must not run after an identity mismatch');
 }
 await root.query('GRANT USAGE ON SCHEMA orio_ledger TO '+reader);await root.query('GRANT SELECT ON orio_ledger.journals TO '+reader);
 const drift=tlsTerminatedFixture(service);
 await assert.rejects(observeMetadataReaderGrants(drift.pool,expected),refused);
 assert.equal(drift.log.queries.at(-1),'ROLLBACK');assert.deepEqual(drift.log.released,[false]);
 await root.query('REVOKE SELECT ON orio_ledger.journals FROM '+reader);await root.query('REVOKE USAGE ON SCHEMA orio_ledger FROM '+reader);
 await observeMetadataReaderGrants(tlsTerminatedFixture(service).pool,expected);
 await assert.rejects(observeMetadataReaderGrants(tlsTerminatedFixture(root).pool,{database,user:decodeURIComponent(rootUrl.username)}),refused);
 const url=new URL(rootUrl);url.pathname='/'+database;const masked=new Pool({connectionString:url.href,options:'-c role='+reader});
 try{await assert.rejects(observeMetadataReaderGrants(tlsTerminatedFixture(masked).pool,expected),refused);}finally{await masked.end();}
 const broken=tlsTerminatedFixture(service,true);
 await assert.rejects(observeMetadataReaderGrants(broken.pool,expected),refused);
 assert.deepEqual(broken.log.released,[true]);
}));
