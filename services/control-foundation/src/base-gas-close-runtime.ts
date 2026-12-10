import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { gasDigest,gasUnits } from './gas-policy.ts';
import { metadataCaSha256,metadataHost } from './metadata-iam.ts';

export const baseGasCloserScope={functionName:'orio-base-gas-close-q1',region:'us-east-1',database:'orio_base_gas_qualification',
 user:'orio_base_gas_worker',mode:'SCOPED_BASE_GAS_QUALIFICATION_IAM'} as const;
type Config=Readonly<{host:string;port:5432;database:string;user:string;region:string}>;
const eligibleHost=/^orio-base-gas-close-q1\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/;

export function baseGasCloserConfiguration(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const scope=baseGasCloserScope,host=env.ORIO_DATABASE_HOST;
 if(env.AWS_REGION!==scope.region||env.AWS_LAMBDA_FUNCTION_NAME!==scope.functionName||env.ORIO_GAS_CLOSE_MODE!==scope.mode||
   env.ORIO_DATABASE_NAME!==scope.database||env.ORIO_DATABASE_USER!==scope.user||!host||host===metadataHost||
   !eligibleHost.test(host)||
   env.ORIO_DATABASE_URL!==undefined||env.DATABASE_URL!==undefined||env.PGPASSWORD!==undefined||
   env.PGHOST!==undefined||env.PGSERVICE!==undefined||env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||
   createHash('sha256').update(ca).digest('hex')!==metadataCaSha256)throw Error('Invalid bound Base gas closer qualification configuration');
 return Object.freeze({host,port:5432 as const,database:scope.database,user:scope.user,region:scope.region});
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

async function invokeBoundClose(connect:()=>Promise<Pick<PoolClient,'query'|'release'>>,approvalDigest:string|null){
 const client=await connect();
 try {
  await client.query('BEGIN');
  const scope=baseGasCloserScope;
  const state=(await client.query<{database:string;login:string;active:string}>(
   'SELECT current_database() AS database,session_user AS login,current_user AS active')).rows[0];
  if(state?.database!==scope.database||state.login!==scope.user||state.active!==scope.user)
   throw Error('Unexpected bound gas closer database identity');
  const result:unknown=(await client.query('SELECT orio_gas.apply_bound_base_close($1) AS result',[approvalDigest])).rows[0]?.result;
  if(result===null||typeof result!=='object'||Array.isArray(result))throw Error('Missing bound close result');
  const projection=result as Record<string,unknown>;
  if(Object.keys(projection).sort().join(',')!=='actualNetworkWei,chargeUnits,reasons,refundUnits,remainderDenominator,remainderNumerator,status'||
    projection.status!=='SETTLED'||!Array.isArray(projection.reasons)||projection.reasons.length!==0)throw Error('Invalid qualification closure result');
  for(const field of ['actualNetworkWei','chargeUnits','refundUnits','remainderNumerator','remainderDenominator']){
   const value=projection[field];
   if(typeof value!=='string')throw Error('Invalid qualification closure amount');
   gasUnits(value,['actualNetworkWei','chargeUnits','remainderDenominator'].includes(field));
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
   if(keys.length!==1&&(keys.length!==2||typeof approvalDigest!=='string'||!/^[a-f0-9]{64}(?![\s\S])/.test(approvalDigest)))
     throw Error('Invalid bound gas closure command identity');
   const closureDigest=await invokeBoundClose(connect,typeof approvalDigest==='string'?approvalDigest:null);
   return {ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',closureDigest,financialExecutionEnabled:false};
  }catch{
   return {ok:false,error:'BOUND_GAS_CLOSURE_REJECTED'};
  }
 };
}

export function createBaseGasCloseRuntime(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const config=baseGasCloserConfiguration(env,ca),pool=new Pool({...config,
  password:baseGasTokenPassword(config,target=>new Signer(target).getAuthToken()),max:1,idleTimeoutMillis:30_000,
  connectionTimeoutMillis:5_000,query_timeout:8_000,ssl:{ca:Buffer.from(ca).toString('utf8'),rejectUnauthorized:true},
  options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'});
 pool.on('error',()=>console.error('Bound gas qualification database connection unavailable'));
 return createBaseGasCloseHandler(()=>pool.connect());
}
