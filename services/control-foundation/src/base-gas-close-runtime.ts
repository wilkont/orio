import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { gasDigest,gasUnits } from './gas-policy.ts';
import { metadataCaSha256,metadataHost } from './metadata-iam.ts';

export const baseGasCloserScope={functionName:'orio-base-gas-close-q1',region:'us-east-1',database:'orio_base_gas_qualification',
 user:'orio_base_gas_worker',mode:'SCOPED_BASE_GAS_QUALIFICATION_IAM'} as const;
export const hostedGasCloserScope={functionName:'orio-base-gas-close-prod',region:'us-east-1',database:'orio_base_ledger',
 user:'orio_base_gas_close_worker',mode:'BASE_GAS_CLOSURE_BOUND'} as const;
type Scope=typeof baseGasCloserScope|typeof hostedGasCloserScope;
type Config=Readonly<{host:string;port:5432;database:string;user:string;region:string}>;
const eligibleHost=/^orio-base-gas-close-q1\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/;
const hostedHost=/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/;
const digest=/^[a-f0-9]{64}(?![\s\S])/;

function checkedConfiguration(scope:Scope,hostPattern:RegExp,env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const host=env.ORIO_DATABASE_HOST;
 if(env.AWS_REGION!==scope.region||env.AWS_LAMBDA_FUNCTION_NAME!==scope.functionName||env.ORIO_GAS_CLOSE_MODE!==scope.mode||
   env.ORIO_DATABASE_NAME!==scope.database||env.ORIO_DATABASE_USER!==scope.user||!host||host===metadataHost||
   !hostPattern.test(host)||
   ['ORIO_DATABASE_URL','DATABASE_URL','PGPASSWORD','PGHOST','PGHOSTADDR','PGOPTIONS','PGSERVICE','PGSERVICEFILE','PGSSLMODE']
    .some(key=>env[key]!==undefined)||env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||
   createHash('sha256').update(ca).digest('hex')!==metadataCaSha256)throw Error('Invalid bound Base gas closer configuration');
 return Object.freeze({host,port:5432 as const,database:scope.database,user:scope.user,region:scope.region});
}

export function baseGasCloserConfiguration(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 try { return checkedConfiguration(baseGasCloserScope,eligibleHost,env,ca); }
 catch { throw Error('Invalid bound Base gas closer qualification configuration'); }
}

export function hostedGasCloserConfiguration(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const config=checkedConfiguration(hostedGasCloserScope,hostedHost,env,ca);
 const version=env.AWS_LAMBDA_FUNCTION_VERSION;
 if(!version||!/^[1-9][0-9]{0,11}(?![\s\S])/.test(version))throw Error('Base gas closer requires a published function version');
 return {...config,versionArn:`arn:aws:lambda:us-east-1:720232346199:function:${hostedGasCloserScope.functionName}:${version}`};
}

export function baseGasTokenPassword(config:Config,issue:(target:Readonly<{hostname:string;port:number;username:string;region:string}>)=>Promise<string>){
 const scope=baseGasCloserScope;
 if(!eligibleHost.test(config.host)||config.port!==5432||config.user!==scope.user||config.region!==scope.region||config.database!==scope.database)
  throw Error('Unexpected bound gas IAM token target');
 const target=Object.freeze({hostname:config.host,port:config.port,username:config.user,region:config.region});
 return async()=>{
  try{
   const token=await issue(target);
   if(typeof token!=='string'||!token.length)throw Error('Empty IAM token');
   return token;
  }catch{throw Error('Qualification gas database authentication unavailable');}
 };
}

async function invokeBoundClose(connect:()=>Promise<Pick<PoolClient,'query'|'release'>>,scope:Scope,approvalDigest:string|null){
 const client=await connect();
 try {
  await client.query('BEGIN');
  const state=(await client.query<{database:string;login:string;active:string;tls:boolean;primary:boolean}>(
   'SELECT current_database() AS database,session_user AS login,current_user AS active,'+
   ' coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,'+
   ' NOT pg_is_in_recovery() AS primary')).rows[0];
  if(state?.database!==scope.database||state.login!==scope.user||state.active!==scope.user||
    (scope===hostedGasCloserScope&&(state.tls!==true||state.primary!==true)))
   throw Error('Unexpected bound gas closer database identity');
  const sql=scope===hostedGasCloserScope
   ?'SELECT orio_gas.apply_hosted_company_close($1) AS result'
   :'SELECT orio_gas.apply_bound_base_close($1) AS result';
  const result:unknown=(await client.query(sql,[approvalDigest])).rows[0]?.result;
  if(result===null||typeof result!=='object'||Array.isArray(result))throw Error('Missing bound close result');
  const projection=result as Record<string,unknown>;
  const companyPaid=scope===hostedGasCloserScope&&projection.status==='COMPANY_PAID_BUNDLE_REVERT';
  const fields=companyPaid?['actualNetworkWei','chargeUnits','refundUnits']:
    ['actualNetworkWei','chargeUnits','refundUnits','remainderNumerator','remainderDenominator'];
  const shape=Object.keys(projection).sort().join(',');
  if(companyPaid
   ?shape!=='actualNetworkWei,chargeUnits,customerCharged,refundUnits,status'||projection.customerCharged!==false||projection.chargeUnits!=='0'
   :shape!=='actualNetworkWei,chargeUnits,reasons,refundUnits,remainderDenominator,remainderNumerator,status'||
     projection.status!=='SETTLED'||!Array.isArray(projection.reasons)||projection.reasons.length!==0)
    throw Error('Invalid bound closure result');
  for(const field of fields){
   const value=projection[field];
   if(typeof value!=='string')throw Error('Invalid bound closure amount');
   gasUnits(value,field==='actualNetworkWei'||field==='remainderDenominator'||field==='chargeUnits'&&!companyPaid);
  }
  await client.query('COMMIT');
  return gasDigest(result);
 }catch(error){
  try{await client.query('ROLLBACK');}catch{/* An unknown commit must be reconciled with the same bound command. */}
  throw error;
 }finally{client.release();}
}

export function createBaseGasCloseHandler(connect:()=>Promise<Pick<PoolClient,'query'|'release'>>){
 return async(event:unknown)=>{
  try{
   if(!event||typeof event!=='object'||Object.getPrototypeOf(event)!==Object.prototype||
     !Object.hasOwn(event,'action')||Reflect.get(event,'action')!=='close-bound-qualification')
     throw Error('Unsupported bound gas closure command');
   const keys=Reflect.ownKeys(event);
   const approvalDigest:unknown=Object.hasOwn(event,'approvalDigest')?Reflect.get(event,'approvalDigest'):null;
   if(keys.length!==1&&(keys.length!==2||typeof approvalDigest!=='string'||!digest.test(approvalDigest)))
     throw Error('Invalid bound gas closure command identity');
   const closureDigest=await invokeBoundClose(connect,baseGasCloserScope,typeof approvalDigest==='string'?approvalDigest:null);
   return {ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',closureDigest,financialExecutionEnabled:false};
  }catch{
   return {ok:false,error:'BOUND_GAS_CLOSURE_REJECTED'};
  }
 };
}

export function createBaseGasCloseRuntime(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const config=baseGasCloserConfiguration(env,ca);
 const pool=gasCloserPool(config,ca,baseGasTokenPassword(config,target=>new Signer(target).getAuthToken()));
 return createBaseGasCloseHandler(()=>pool.connect());
}

function gasCloserPool(config:Config,ca:Uint8Array,password:()=>Promise<string>){
 const pool=new Pool({...config,password,max:1,idleTimeoutMillis:30_000,
  connectionTimeoutMillis:5_000,query_timeout:8_000,ssl:{ca:Buffer.from(ca).toString('utf8'),rejectUnauthorized:true},
  options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'});
 pool.on('error',()=>console.error('Bound Base gas database connection unavailable'));
 return pool;
}

/** Executes only an admitted closure on the ledger. No RPC, signing, or consent creation. */
export function createHostedGasCloseHandler(versionArn:string,connect:()=>Promise<Pick<PoolClient,'query'|'release'>>){
 return async(event:unknown,context?:{invokedFunctionArn?:string})=>{
  try{
   if(context?.invokedFunctionArn!==versionArn||!event||typeof event!=='object'||
      Object.getPrototypeOf(event)!==Object.prototype||Reflect.ownKeys(event).length!==2||
      !Object.hasOwn(event,'action')||Reflect.get(event,'action')!=='close-approved-base-gas'||
      !Object.hasOwn(event,'approvalDigest'))throw Error('Unsupported hosted Base gas action');
   const approvalDigest:unknown=Reflect.get(event,'approvalDigest');
   if(typeof approvalDigest!=='string'||!digest.test(approvalDigest))throw Error('Invalid Base gas approval digest');
   const closureDigest=await invokeBoundClose(connect,hostedGasCloserScope,approvalDigest);
   return {ok:true,closureDigest,financialExecutionEnabledByWorker:false} as const;
  }catch{
   return {ok:false,error:'BOUND_GAS_CLOSURE_REJECTED'} as const;
  }
 };
}

export function createHostedGasCloseRuntime(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const {versionArn,...config}=hostedGasCloserConfiguration(env,ca);
 const token=new Signer({hostname:config.host,port:config.port,username:config.user,region:config.region});
 const pool=gasCloserPool(config,ca,()=>token.getAuthToken());
 return createHostedGasCloseHandler(versionArn,()=>pool.connect());
}
