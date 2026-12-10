import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const pinnedLocalSha256='8c9908e6f76cbdbf49f1b12a9d3ddd4a89b9331b7e078013875e224b1e0f222a';
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

/** Derive the paused production access SQL from the exact rehearsed journal. */
export async function prepareHostedBaseTreasuryCredit(){
 const [raw,staging]=await Promise.all([
  readFile(new URL('../pending-migrations/027_base_company_treasury_local_credit.sql',import.meta.url),'utf8'),
  readFile(new URL('../pending-migrations/base-hosted-company-treasury-stage.sql',import.meta.url),'utf8'),
 ]);
 const local=raw.replaceAll('\r\n','\n');
 const start=local.indexOf('CREATE ROLE orio_base_treasury_credit NOLOGIN;');
 const end=local.lastIndexOf('COMMIT;');
 if(sha(local)!==pinnedLocalSha256||start<0||end<=start)throw Error('Unexpected company treasury journal source');
 const journal=local.slice(start,end).replace("current_database()<>'orio_base_treasury_qualification'","current_database()<>'orio_base_ledger'")
  .replace('LOCAL_COMPANY_GAS_CREDIT_RECORDED','HOSTED_COMPANY_GAS_CREDIT_RECORDED');
 const sql=`BEGIN;
SET LOCAL search_path=pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';
DO $$ BEGIN
 IF current_database()<>'orio_base_ledger' OR session_user<>'orio_base_admin' OR current_user<>session_user
    OR pg_is_in_recovery()
    OR NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=current_user::regrole)
    OR NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='rds_iam' AND NOT rolcanlogin AND NOT rolsuper)
    OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
 THEN RAISE EXCEPTION 'Hosted company treasury installation requires the production owner over TLS'; END IF;
 IF NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state='DEPOSIT_PAUSED')
    OR EXISTS (SELECT FROM orio_gas.reservations)
    OR EXISTS (SELECT FROM orio_ledger.balances WHERE id='gas_eth_available_8453' AND units<>'0')
    OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('orio_base_treasury_credit','orio_base_treasury_credit_worker','orio_base_treasury_stage_worker'))
    OR EXISTS (SELECT FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
      WHERE d.datname=current_database() AND a.grantee=0 AND a.privilege_type='CONNECT')
 THEN RAISE EXCEPTION 'Hosted company treasury installation requires a paused unfunded ledger'; END IF;
END $$;
${journal}${staging.replaceAll('\r\n','\n')}
CREATE ROLE orio_base_treasury_credit_worker NOLOGIN IN ROLE rds_iam, orio_base_treasury_credit;
CREATE ROLE orio_base_treasury_stage_worker NOLOGIN IN ROLE rds_iam;
GRANT CONNECT ON DATABASE orio_base_ledger TO orio_base_treasury_credit_worker,orio_base_treasury_stage_worker;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_treasury_stage_worker;
GRANT EXECUTE ON FUNCTION orio_gas.stage_hosted_base_company_credit(jsonb) TO orio_base_treasury_stage_worker;
DO $$ DECLARE login text; BEGIN
 FOREACH login IN ARRAY ARRAY['orio_base_treasury_credit_worker','orio_base_treasury_stage_worker'] LOOP
  IF has_table_privilege(login,'orio_gas.base_company_credit_commands','SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege(login,'orio_gas.base_company_credit_receipts','SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege(login,'orio_ledger.journals','SELECT,INSERT,UPDATE,DELETE')
     OR has_schema_privilege(login,'orio_gas','CREATE')
     OR has_function_privilege(login,'orio_gas.apply_bound_base_company_credit()','EXECUTE')
       IS DISTINCT FROM (login='orio_base_treasury_credit_worker')
     OR has_function_privilege(login,'orio_gas.stage_hosted_base_company_credit(jsonb)','EXECUTE')
       IS DISTINCT FROM (login='orio_base_treasury_stage_worker')
  THEN RAISE EXCEPTION 'Hosted company treasury role exceeds its exact operation'; END IF;
 END LOOP;
END $$;
COMMIT;
`;
 return {sql,sha256:sha(sql)};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const output=process.argv[2];
 if(process.argv.length!==3||!output?.endsWith('.sql'))throw Error('Supply a new SQL output path');
 const result=await prepareHostedBaseTreasuryCredit();
 await writeFile(output,result.sql,{flag:'wx',mode:0o600});
 console.log(JSON.stringify({sha256:result.sha256,sqlExecuted:false,financialExecutionEnabled:false}));
}
