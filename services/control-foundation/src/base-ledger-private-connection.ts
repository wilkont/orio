import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { metadataCaSha256 } from './metadata-iam.ts';

const account='720232346199',region='us-east-1',database='orio_base_ledger',instance='orio-base-ledger-prod',port=5432;
const roleByLogin={
 orio_base_treasury_stage_worker:'orio-base-treasury-stager',
 orio_base_treasury_credit_worker:'orio-base-treasury-poster',
 orio_base_wallet_admission_worker:'orio-base-wallet-admission-binder',
 orio_base_wallet_dispatch_worker:'orio-base-wallet-dispatch-qualifier',
} as const;
type Login=keyof typeof roleByLogin;
type Target={databaseHost:string;databaseResourceId:string};
type AwsQuery=(...args:string[])=>Record<string,unknown>;

export function verifyPrivateBaseLedgerDatabase(target:Target,login:Login,aws:AwsQuery){
 if(!Object.hasOwn(roleByLogin,login))throw Error('Unexpected private ledger AWS role');
 const identity=aws('sts','get-caller-identity');
 if(identity.Account!==account)throw Error('Unexpected private ledger AWS account');
 if(typeof identity.Arn!=='string'||!identity.Arn.startsWith(`arn:aws:sts::${account}:assumed-role/${roleByLogin[login]}/`))
  throw Error('Unexpected private ledger AWS role');
 const instances=aws('rds','describe-db-instances','--db-instance-identifier',instance).DBInstances;
 const db=Array.isArray(instances)&&instances.length===1?instances[0]:undefined;
 if(!db||db.DBInstanceArn!==`arn:aws:rds:${region}:${account}:db:${instance}`||db.DbiResourceId!==target.databaseResourceId||
    db.Endpoint?.Address!==target.databaseHost||db.Endpoint?.Port!==port||db.DBName!==database||
    db.DBInstanceStatus!=='available'||db.Engine!=='postgres'||db.PubliclyAccessible!==false||db.StorageEncrypted!==true||
    db.IAMDatabaseAuthenticationEnabled!==true)throw Error('Unexpected physical private ledger or IAM authentication configuration');
}

export function privateBaseLedgerConnection(target:Target,login:Login,ca:Uint8Array,
 env:Readonly<Record<string,string|undefined>>=process.env){
 const {databaseHost:host,databaseResourceId}=target;
 if(!Object.hasOwn(roleByLogin,login)||!/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(host)||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(databaseResourceId)||createHash('sha256').update(ca).digest('hex')!==metadataCaSha256||
    ['PGHOST','PGHOSTADDR','PGOPTIONS','PGPASSWORD','PGSERVICE','PGSERVICEFILE','PGSSLMODE','DATABASE_URL','ORIO_DATABASE_URL']
      .some(key=>env[key]!==undefined)||env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error('Invalid private ledger transport');
 const trustedCa=Buffer.from(ca).toString('utf8');
 let pool:Pool|undefined;
 const verify=()=>verifyPrivateBaseLedgerDatabase({databaseHost:host,databaseResourceId},login,(...args)=>JSON.parse(execFileSync('aws',[
  ...args,'--region',region,'--no-cli-pager','--output','json',
 ],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:65_536,
  env:{...env,AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true'}})));
 return {
  verify,
  async connect(){
   verify();
   if(!pool){
    const signer=new Signer({hostname:host,port,username:login,region});
    pool=new Pool({host,port,database,user:login,password:()=>signer.getAuthToken(),max:1,
     connectionTimeoutMillis:5_000,query_timeout:8_000,ssl:{ca:trustedCa,rejectUnauthorized:true},
     options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'});
    pool.on('error',()=>console.error('Private Base ledger connection unavailable'));
   }
   return pool.connect();
  },
  async close(){await pool?.end();},
 };
}
