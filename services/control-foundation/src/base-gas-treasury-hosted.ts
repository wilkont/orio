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
 if(login!=='orio_base_treasury_credit_worker'||!prepared.observation.rotationGasOpening||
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

async function inPrivateTreasurySession<T>(connect:PrivateConnection,expectedLogin:string,action:(client:Client)=>Promise<T>){
 const client=await connect();
 try{
  await client.query('BEGIN');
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
