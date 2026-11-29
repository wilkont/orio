import type { PoolClient } from 'pg';
import { gasDigest } from './gas-policy.ts';

const localDatabase='orio_base_ledger_qualification';
const roles=[
 {login:'orio_base_ledger_worker',group:'orio_base_ledger_import',
  functions:['base_release_binding()','base_bound_deployment()','base_import_claim(text)',
    'base_import_account(text, text, text, text)','base_import_balance(text)',
    'base_import_journal(text, jsonb)','base_import_fact(text, jsonb, bigint)']},
 {login:'orio_base_ledger_install_worker',group:'orio_base_ledger_installer',functions:['consume_bound_base_install()']},
] as const;
const tables=['deployments','facts'];
const update=['state','version','pending_units','company_units','block_number','log_index'];
const equal=(actual:readonly string[],expected:readonly string[])=>[...actual].sort().join('\n')===[...expected].sort().join('\n');

/** Read-only disposable PostgreSQL catalog audit. It never grants permissions
 * and does not attest TLS or a real hosted principal. */
export async function auditLocalBaseLedgerSqlPolicy(client:PoolClient,mode:'installation'|'restored-writer-only'='installation'){
 if(mode!=='installation'&&mode!=='restored-writer-only')throw Error('Unknown disposable Base ledger policy mode');
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  const session=(await client.query<{db:string;tester:boolean}>(`SELECT current_database() AS db,
    current_user=session_user AND current_user='postgres' AS tester`)).rows[0];
  if(session?.db!==localDatabase||!session.tester)throw Error('Disposable Base ledger policy audit identity denied');
  await client.query("SET LOCAL statement_timeout='5s'");
  const identities=[];
  for(const role of roles){
   const writer=role.login==='orio_base_ledger_worker';
   const shouldConnect=writer||mode==='installation';
   const args=[role.login,role.group];
   const principal=(await client.query(`SELECT w.rolcanlogin AND NOT(w.rolsuper OR w.rolcreatedb OR w.rolcreaterole OR
      w.rolreplication OR w.rolbypassrls) AND w.rolinherit AS safe,
      NOT(g.rolcanlogin OR g.rolsuper OR g.rolcreatedb OR g.rolcreaterole OR g.rolreplication OR g.rolbypassrls) AS group_safe,
      has_database_privilege(w.oid,current_database(),'CONNECT') AS connects,
      NOT(has_database_privilege(w.oid,current_database(),'CREATE,TEMP')) AS database_restricted
      FROM pg_roles w JOIN pg_roles g ON g.rolname=$2 WHERE w.rolname=$1`,args)).rows[0];
   const members=(await client.query<{name:string}>(`SELECT r.rolname::text AS name FROM pg_roles r
      WHERE r.rolname<>$1 AND pg_has_role($1,r.oid,'MEMBER')`,[role.login])).rows.map(x=>x.name);
   if(!principal?.safe||!principal.group_safe||principal.connects!==shouldConnect||!principal.database_restricted||!equal(members,[role.group]))
    throw Error('Base ledger SQL role membership or database privileges exceed the exact scope');
   const mayCreate=(await client.query(`SELECT 1 FROM pg_namespace WHERE has_schema_privilege($1,oid,'CREATE') LIMIT 1`,[role.login])).rowCount;
   const schemaUsage=(await client.query<{name:string}>(`SELECT nspname::text AS name FROM pg_namespace
    WHERE nspname LIKE 'orio_%' AND has_schema_privilege($1,oid,'USAGE')`,[role.login])).rows.map(x=>x.name);
   const sequences=(await client.query(`SELECT 1 FROM pg_class WHERE
    CASE WHEN relkind='S' THEN has_sequence_privilege($1,oid,'USAGE,SELECT,UPDATE') ELSE false END LIMIT 1`,[role.login])).rowCount;
   const relations=(await client.query<{name:string;write:boolean;reads:boolean;reads_all:boolean}>(`SELECT n.nspname||'.'||c.relname AS name,
     has_table_privilege($1,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
     has_any_column_privilege($1,c.oid,'INSERT,REFERENCES') AS write,
     has_any_column_privilege($1,c.oid,'SELECT') AS reads, has_table_privilege($1,c.oid,'SELECT') AS reads_all
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f')`,[role.login])).rows;
   const updates=(await client.query<{name:string}>(`SELECT n.nspname||'.'||c.relname||'.'||a.attname AS name
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f')
      AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege($1,c.oid,a.attnum,'UPDATE')`,[role.login])).rows.map(x=>x.name);
   const functions=(await client.query<{name:string;protected:boolean;definition:string}>(`SELECT
      n.nspname||'.'||p.proname||'('||oidvectortypes(p.proargtypes)||')' AS name,
      p.prosecdef AND pg_get_userbyid(p.proowner)='postgres' AND
        coalesce(p.proconfig @> ARRAY['search_path=pg_catalog'],false) AS protected,
      pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
      AND has_schema_privilege($1,n.oid,'USAGE') AND has_function_privilege($1,p.oid,'EXECUTE') ORDER BY name`,[role.login])).rows;
   if(mayCreate||sequences||!equal(schemaUsage,['orio_autonomous'])||relations.some(r=>r.write||r.reads!==r.reads_all)||
      !equal(relations.filter(r=>r.reads).map(r=>r.name),writer?tables.map(t=>'orio_autonomous.'+t):[])||
      !equal(updates,writer?update.map(c=>'orio_autonomous.deployments.'+c):[])||
      !equal(functions.map(f=>f.name),role.functions.map(f=>'orio_autonomous.'+f))||functions.some(f=>!f.protected))
    throw Error('Base ledger SQL tables, columns or routines exceed the exact scope');
   identities.push({login:role.login,group:role.group,connects:shouldConnect,
    functions:functions.map(f=>({routine:f.name,digest:gasDigest(f.definition)})),updates:updates.sort()});
  }
  const policies=(await client.query(`SELECT p.tablename,p.policyname,p.cmd,p.roles::text,p.qual,p.with_check,c.relrowsecurity
   FROM pg_policies p JOIN pg_namespace n ON n.nspname=p.schemaname
   JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=p.tablename
   WHERE p.schemaname='orio_autonomous' AND p.tablename IN ('deployments','facts') ORDER BY p.tablename`)).rows;
  if(policies.length!==2||policies.some((p,i)=>!p.relrowsecurity||p.tablename!==tables[i]||
    p.policyname!==['base_importer_deployment','base_importer_facts'][i]||p.cmd!==['ALL','SELECT'][i]||
    p.roles!=='{orio_base_ledger_import}'||p.with_check!==null||
    p.qual!==['(id = orio_autonomous.base_bound_deployment())','(deployment_id = orio_autonomous.base_bound_deployment())'][i]))
   throw Error('Base ledger row policies do not enforce the reviewed binding');
  const evidenceDigest=gasDigest({identities,policies});
  await client.query('ROLLBACK');
  return {status:'LOCAL_BASE_LEDGER_SQL_POLICY_VERIFIED' as const,mode,evidenceDigest,financialExecutionEnabled:false};
 }catch(error){await client.query('ROLLBACK');throw error;}
}
