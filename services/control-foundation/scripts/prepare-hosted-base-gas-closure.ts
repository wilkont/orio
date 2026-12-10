import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hostedGasCloserScope } from '../src/base-gas-close-runtime.ts';
import { hostedGasStager } from '../src/base-gas-hosted-admission.ts';

/** Prepare an offline review copy. The installer never connects to a database. */
export async function prepareHostedBaseGasClosure(){
  const [source,hosted]=await Promise.all([
    readFile(new URL('../pending-migrations/024_bound_base_gas_close.sql',import.meta.url),'utf8'),
    readFile(new URL('../pending-migrations/base-hosted-gas-closure.sql',import.meta.url),'utf8'),
  ]);
  const start='CREATE TABLE orio_gas.base_close_commands(';
  const first=source.indexOf(start);
  const end=source.lastIndexOf('COMMIT;');
  if(first<0||end<first||source.indexOf(start,first+1)!==-1||source.slice(end+7).trim()||
     !source.slice(first,end).includes('GRANT EXECUTE ON FUNCTION orio_gas.apply_bound_base_close(text) TO orio_base_gas_closer;'))
    throw Error('Unexpected Base gas accounting migration shape');
  const shared=source.slice(first,end).replaceAll('\r\n','\n');
  const {database,user}=hostedGasCloserScope;
  return `BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
DO $$ BEGIN
 IF current_database() <> '${database}' OR session_user <> 'orio_base_admin' OR current_user <> session_user
    OR pg_is_in_recovery()
    OR NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=current_user::regrole)
    OR NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='rds_iam' AND NOT rolcanlogin AND NOT rolsuper)
    OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
 THEN RAISE EXCEPTION 'Hosted Base gas installation requires the production owner over TLS'; END IF;
 IF NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state='DEPOSIT_PAUSED')
    OR EXISTS (SELECT FROM orio_gas.reservations)
    OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('orio_base_gas_closer','${user}','${hostedGasStager}'))
    OR EXISTS (SELECT FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) p
               WHERE d.datname=current_database() AND p.grantee=0 AND p.privilege_type='CONNECT')
 THEN RAISE EXCEPTION 'Hosted Base gas installation requires a paused unopened ledger'; END IF;
END $$;
CREATE ROLE orio_base_gas_closer NOLOGIN;
${shared}${hosted.replaceAll('\r\n','\n')}
CREATE ROLE ${user} NOLOGIN IN ROLE rds_iam, orio_base_gas_closer;
CREATE ROLE ${hostedGasStager} NOLOGIN IN ROLE rds_iam;
GRANT CONNECT ON DATABASE ${database} TO ${user};
GRANT CONNECT ON DATABASE ${database} TO ${hostedGasStager};
GRANT USAGE ON SCHEMA orio_gas TO ${hostedGasStager};
GRANT EXECUTE ON FUNCTION orio_gas.stage_hosted_company_close(jsonb) TO ${hostedGasStager};
DO $$ BEGIN
 IF has_table_privilege('${user}','orio_gas.base_close_commands','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${user}','orio_gas.costs','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${user}','orio_gas.hosted_company_close_evidence','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${user}','orio_gas.hosted_company_close_receipts','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${user}','orio_ledger.journals','SELECT,INSERT,UPDATE,DELETE')
    OR has_schema_privilege('${user}','orio_gas','CREATE')
    OR has_function_privilege('${user}','orio_gas.apply_bound_base_close(text)','EXECUTE')
    OR has_function_privilege('${user}','orio_gas.stage_hosted_company_close(jsonb)','EXECUTE')
    OR NOT has_function_privilege('${user}','orio_gas.apply_hosted_company_close(text)','EXECUTE')
    OR has_table_privilege('${hostedGasStager}','orio_gas.base_close_commands','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${hostedGasStager}','orio_gas.hosted_company_close_evidence','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('${hostedGasStager}','orio_ledger.journals','SELECT,INSERT,UPDATE,DELETE')
    OR has_function_privilege('${hostedGasStager}','orio_gas.apply_bound_base_close(text)','EXECUTE')
    OR has_function_privilege('${hostedGasStager}','orio_gas.apply_hosted_company_close(text)','EXECUTE')
    OR NOT has_function_privilege('${hostedGasStager}','orio_gas.stage_hosted_company_close(jsonb)','EXECUTE')
 THEN RAISE EXCEPTION 'Hosted Base gas worker access exceeds the bound closure'; END IF;
END $$;
COMMIT;
`;
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  if(process.argv.length!==3||!process.argv[2]?.endsWith('.sql'))throw Error('Provide a new private SQL output path');
  const sql=await prepareHostedBaseGasClosure();
  await writeFile(process.argv[2],sql,{flag:'wx'});
  console.log(JSON.stringify({sha256:createHash('sha256').update(sql).digest('hex'),financialExecutionEnabled:false}));
}
