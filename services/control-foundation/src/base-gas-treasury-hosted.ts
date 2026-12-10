import type { PoolClient } from 'pg';
import { prepareBaseCompanyGasAccounting } from './base-gas-treasury-accounting.ts';
import { gasUnits } from './gas-policy.ts';

type Observation=Parameters<typeof prepareBaseCompanyGasAccounting>[0];
type Client=Pick<PoolClient,'query'|'release'>;
type PrivateConnection=()=>Promise<Client>;
const digest=/^[a-f0-9]{64}(?![\s\S])/;

export interface HostedBaseTreasuryTarget {
 account:'720232346199'; region:'us-east-1'; databaseHost:string; databaseResourceId:string;
 releaseDigest:string; contractSetDigest:string; firstProvider:string; secondProvider:string;
}

export const hostedTreasuryPrivilegesSql=`SELECT
  current_setting('transaction_read_only') = 'on' AS read_only,
  EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolcanlogin
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) AS restricted,
  ARRAY(SELECT rolname::text FROM pg_catalog.pg_roles WHERE rolname <> current_user
    AND pg_has_role(oid, 'MEMBER') ORDER BY rolname) AS memberships,
  ARRAY(SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname LIKE 'orio\\_%' OR n.nspname = 'public') AND has_schema_privilege(n.oid, 'USAGE')
      AND has_function_privilege(p.oid, 'EXECUTE') ORDER BY 1) AS functions,
  EXISTS (SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname LIKE 'orio\\_%' OR n.nspname = 'public') AND
      CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')
           WHEN c.relkind IN ('r','v','m','f','p') THEN
             has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
             OR has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
           ELSE false END) AS relation_access,
  (has_database_privilege(current_database(), 'CREATE,TEMPORARY') OR EXISTS (SELECT FROM pg_catalog.pg_namespace
    WHERE (nspname LIKE 'orio\\_%' OR nspname = 'public') AND has_schema_privilege(oid, 'CREATE'))) AS create_access`;

/** Catalog-only proof for an authenticated, paused installation. Executes no treasury functions. */
export async function probeHostedBaseTreasuryPrivileges(operation:'stage'|'post',connect:PrivateConnection){
 const staging=operation==='stage';
 const login=staging?'orio_base_treasury_stage_worker':'orio_base_treasury_credit_worker';
 const expectedFunction=staging?'orio_gas.stage_hosted_base_company_credit(p jsonb)':'orio_gas.apply_bound_base_company_credit()';
 const expectedMemberships=staging?['rds_iam']:['orio_base_treasury_credit','rds_iam'];
 return inPrivateTreasurySession(connect,login,async client=>{
  const check=await client.query<{read_only:boolean;restricted:boolean;memberships:string[];functions:string[];
    relation_access:boolean;create_access:boolean}>(hostedTreasuryPrivilegesSql);
  const row=check.rows[0];
  if(check.rows.length!==1||row?.read_only!==true||row.restricted!==true||row.relation_access!==false||
     row.create_access!==false||row.memberships.join(',')!==expectedMemberships.join(',')||
     row.functions.length!==1||row.functions[0]!==expectedFunction)throw Error('Hosted Treasury privileges differ from the approved scope');
  return {status:'HOSTED_BASE_TREASURY_PERMISSIONS_VERIFIED' as const,login,operation,readOnly:true as const,
    callableFunction:expectedFunction,directRelationAccess:false as const,financialExecutionEnabled:false as const};
 },true);
}

/** Verifies finalized evidence before opening a staging connection. No journal posting. */
export async function stageHostedBaseTreasuryCredit(input:Observation,target:HostedBaseTreasuryTarget,connect:PrivateConnection){
 const {deployment,first,second}=input;
 if(target.account!=='720232346199'||target.region!=='us-east-1'||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(target.databaseResourceId)||
    !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(target.databaseHost)||
    deployment.mode!=='public-live'||deployment.chainId!=='8453'||deployment.releaseDigest!==target.releaseDigest||
    deployment.contractSetDigest!==target.contractSetDigest||first.sourceId!==target.firstProvider||
    second.sourceId!==target.secondProvider||target.firstProvider===target.secondProvider)
   throw Error('Unbound hosted company Treasury target');
 const prepared=await prepareBaseCompanyGasAccounting(input);
 const {login,...command}=prepared.command;
 if(login!=='orio_base_treasury_credit_worker'||!(prepared.observation.rotationGasOpening||prepared.observation.fixedGasOpening)||
    command.depositBeforeWei!=='0'||command.depositAfterWei!==command.depositWei)
   throw Error('Hosted accounting requires the first company gas deposit');
 const proof={...command,contractSetDigest:target.contractSetDigest,firstProvider:target.firstProvider,secondProvider:target.secondProvider};
 return inPrivateTreasurySession(connect,'orio_base_treasury_stage_worker',async client=>{
  const response=await client.query<{authorization_id:string}>(
    'SELECT orio_gas.stage_hosted_base_company_credit($1::jsonb) AS authorization_id',[JSON.stringify(proof)]);
  if(response.rows.length!==1||response.rows[0]?.authorization_id!==command.authorizationId)
    throw Error('Unexpected hosted company Treasury staging receipt');
  return {status:'HOSTED_COMPANY_GAS_CREDIT_STAGED' as const,authorizationId:command.authorizationId,
    evidenceDigest:command.evidenceDigest,depositWei:command.depositWei,
    networkFeeWei:prepared.observation.networkFees.totalWei,ledgerPosted:false as const,financialExecutionEnabled:false as const};
 });
}

/** The credit login can consume only the staged journal. Exact expected
 * evidence is checked before committing and remains safe to retry. */
export async function recordHostedBaseTreasuryCredit(expected:Pick<Awaited<ReturnType<typeof stageHostedBaseTreasuryCredit>>,
 'authorizationId'|'evidenceDigest'|'depositWei'|'networkFeeWei'>,connect:PrivateConnection){
 if(!digest.test(expected.authorizationId)||!digest.test(expected.evidenceDigest))
   throw Error('Missing exact company treasury accounting evidence');
 gasUnits(expected.depositWei,true);
 gasUnits(expected.networkFeeWei,true);
 return inPrivateTreasurySession(connect,'orio_base_treasury_credit_worker',async client=>{
  const result=await client.query<{receipt:Record<string,unknown>}>('SELECT orio_gas.apply_bound_base_company_credit() AS receipt');
  const receipt=result.rows[0]?.receipt;
  if(result.rows.length!==1||!receipt||receipt.status!=='HOSTED_COMPANY_GAS_CREDIT_RECORDED'||
     receipt.authorizationId!==expected.authorizationId||receipt.evidenceDigest!==expected.evidenceDigest||
     receipt.depositWei!==expected.depositWei||receipt.companyNetworkFeeWei!==expected.networkFeeWei||
     typeof receipt.journalSequence!=='string'||receipt.financialExecutionEnabled!==false)
    throw Error('Hosted company Treasury journal differs from the exact evidence');
  gasUnits(receipt.journalSequence,true);
  return receipt;
 });
}

async function inPrivateTreasurySession<T>(connect:PrivateConnection,expectedLogin:string,action:(client:Client)=>Promise<T>,readOnly=false){
 const client=await connect();
 try{
  await client.query(readOnly?'BEGIN READ ONLY':'BEGIN');
  const identity=(await client.query<{database:string;login:string;effective:string;tls:boolean;primary:boolean}>(
   'SELECT current_database() AS database,session_user AS login,current_user AS effective,'+
   ' coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls, NOT pg_is_in_recovery() AS primary')).rows[0];
  if(identity?.database!=='orio_base_ledger'||identity.login!==expectedLogin||identity.effective!==expectedLogin||
     identity.tls!==true||identity.primary!==true)throw Error('Unexpected hosted company Treasury database session');
  const result=await action(client);
  if((await client.query('COMMIT')).command!=='COMMIT')throw Error('Company Treasury commit must be reconciled by exact retry');
  return result;
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* The retained receipt is safely recoverable by exact retry. */}
  throw error;
 }finally{client.release();}
}
