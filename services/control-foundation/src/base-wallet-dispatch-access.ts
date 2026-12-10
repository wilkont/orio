import type { PoolClient } from 'pg';

export const dispatchGrantsQuery=`SELECT
    has_function_privilege(current_user,'orio_gas.claim_hosted_base_wallet_dispatch(jsonb)','EXECUTE') AS claim,
    has_function_privilege(current_user,'orio_gas.read_hosted_base_wallet_dispatch(jsonb)','EXECUTE') AS read_attempt,
    has_function_privilege(current_user,'orio_gas.bind_hosted_base_wallet_admission(jsonb)','EXECUTE') AS bind,
    has_schema_privilege(current_user,'orio_gas','CREATE') AS create_schema_objects,
    EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname=current_user
           AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS elevated,
    EXISTS(SELECT FROM (VALUES ('orio_gas.hosted_base_wallet_dispatch_claims'),
      ('orio_gas.hosted_base_wallet_admissions'),('orio_gas.execution_bindings'),('orio_gas.reservations')) AS t(name)
      WHERE has_table_privilege(current_user,t.name,
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(current_user,t.name,'SELECT,INSERT,UPDATE,REFERENCES')) AS direct_table_access`;
export const dispatchIdentityQuery=`SELECT current_database() AS db,session_user AS login,current_user AS effective,
 coalesce((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
 NOT pg_is_in_recovery() AS primary`;

export function verifyDispatchIdentity(identity: Record<string,unknown>|undefined,
 expectedLogin:'orio_base_wallet_dispatch_worker'|'orio_base_wallet_dispatch_reader'='orio_base_wallet_dispatch_worker'){
 if(identity?.db!=='orio_base_ledger'||identity.tls!==true||identity.primary!==true||
    identity.login!==expectedLogin||identity.effective!==identity.login)
  throw Error('Unexpected private hosted wallet dispatch session');
}

/** Inspect the hosted login without consuming a customer operation or opening a bundler connection. */
export async function inspectHostedBaseWalletDispatchSession(connect:()=>Promise<Pick<PoolClient,'query'|'release'>>){
 const client=await connect();
 try{
  await client.query('BEGIN READ ONLY');
  const {rows:[identity]}=await client.query(dispatchIdentityQuery);
  verifyDispatchIdentity(identity);
  const {rows:[grants]}=await client.query(dispatchGrantsQuery);
  if(grants?.claim!==true||grants.read_attempt!==true||grants.bind!==false||grants.create_schema_objects!==false||
     grants.elevated!==false||grants.direct_table_access!==false)
   throw Error('Hosted wallet dispatch login has unexpected permissions');
  return {status:'HOSTED_BASE_WALLET_DISPATCH_ACCESS_VERIFIED',claimExecuted:false,
   submitted:false,financialExecutionEnabled:false};
 }finally{
  try{await client.query('ROLLBACK');}finally{client.release();}
 }
}
