import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import type { HostedBaseTreasuryTarget } from './base-gas-treasury-hosted.ts';
import { metadataCaSha256 } from './metadata-iam.ts';

const database='orio_base_ledger';
const instance='orio-base-ledger-prod';
export const treasuryStageLogin='orio_base_treasury_stage_worker';
export const treasuryCreditLogin='orio_base_treasury_credit_worker';
const digest=/^[a-f0-9]{64}(?![\s\S])/;
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

export function readPinnedTreasuryArtifact(bytes:Uint8Array,expected:string):unknown {
 if(!digest.test(expected)||sha(bytes)!==expected)throw Error('Untrusted private treasury artifact');
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}

export function readHostedTreasuryTarget(bytes:Uint8Array,expected:string):HostedBaseTreasuryTarget {
 const value=readPinnedTreasuryArtifact(bytes,expected) as HostedBaseTreasuryTarget;
 if(!value||Object.keys(value).sort().join(',')!=='account,contractSetDigest,databaseHost,databaseResourceId,firstProvider,region,releaseDigest,secondProvider'||
    value.account!=='720232346199'||value.region!=='us-east-1'||
    !/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(value.databaseHost)||
    !/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(value.databaseResourceId)||
    ![value.contractSetDigest,value.releaseDigest].every(d=>typeof d==='string'&&digest.test(d)&&d!=='0'.repeat(64))||
    ![value.firstProvider,value.secondProvider].every(p=>typeof p==='string'&&/^[a-z0-9][a-z0-9.-]+(?![\s\S])/.test(p))||
    value.firstProvider===value.secondProvider)throw Error('Invalid hosted Treasury target');
 return Object.freeze(value);
}

type AwsQuery=(...args:string[])=>Record<string,unknown>;
type TreasuryLogin=typeof treasuryStageLogin|typeof treasuryCreditLogin;
export function verifyHostedTreasuryDatabase(target:HostedBaseTreasuryTarget,login:TreasuryLogin,aws:AwsQuery){
 const identity=aws('sts','get-caller-identity');
 const role=login===treasuryStageLogin?'orio-base-treasury-stager':'orio-base-treasury-poster';
 if(identity.Account!==target.account)throw Error('Unexpected Treasury AWS account');
 if(typeof identity.Arn!=='string'||!identity.Arn.startsWith(`arn:aws:sts::${target.account}:assumed-role/${role}/`))
   throw Error('Unexpected Treasury AWS role');
 const instances=aws('rds','describe-db-instances','--db-instance-identifier',instance).DBInstances;
 const db=Array.isArray(instances)&&instances.length===1?instances[0]:undefined;
 if(!db||db.DBInstanceArn!==`arn:aws:rds:${target.region}:${target.account}:db:${instance}`||
    db.DbiResourceId!==target.databaseResourceId||db.Endpoint?.Address!==target.databaseHost||db.Endpoint?.Port!==5432||
    db.DBName!==database||db.DBInstanceStatus!=='available'||db.Engine!=='postgres'||db.PubliclyAccessible!==false||
    db.StorageEncrypted!==true||db.IAMDatabaseAuthenticationEnabled!==true)
   throw Error('Unexpected physical Treasury ledger or IAM authentication configuration');
}

export function hostedTreasuryConnection(target:HostedBaseTreasuryTarget,login:TreasuryLogin,
 ca:Uint8Array,env:Readonly<Record<string,string|undefined>>=process.env){
 if((login!==treasuryStageLogin&&login!==treasuryCreditLogin)||sha(ca)!==metadataCaSha256||
    ['PGHOST','PGHOSTADDR','PGOPTIONS','PGPASSWORD','PGSERVICE','PGSERVICEFILE','PGSSLMODE','DATABASE_URL','ORIO_DATABASE_URL']
      .some(key=>env[key]!==undefined)||env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error('Invalid private Treasury transport');
 const {databaseHost:host,region}=target;
 const port=5432;
 let pool:Pool|undefined;
 return {
  async connect(){
   verifyHostedTreasuryDatabase(target,login,(...args)=>JSON.parse(execFileSync('aws',[
    ...args,'--region',region,'--no-cli-pager','--output','json',
   ],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:65_536})));
   if(!pool){
    const signer=new Signer({hostname:host,port,username:login,region});
    pool=new Pool({host,port,database,user:login,password:()=>signer.getAuthToken(),max:1,
     connectionTimeoutMillis:5_000,query_timeout:8_000,ssl:{ca:Buffer.from(ca).toString('utf8'),rejectUnauthorized:true},
     options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'});
    pool.on('error',()=>console.error('Private Treasury ledger connection unavailable'));
   }
   return pool.connect();
  },
  async close(){await pool?.end();},
 };
}
