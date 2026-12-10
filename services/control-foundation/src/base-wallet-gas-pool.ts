import { createHash } from 'node:crypto';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { metadataCaSha256 } from './metadata-iam.ts';

export function createWalletGasPool(host:string,user:'orio_base_wallet_dispatch_reader'|'orio_base_wallet_gas_stager',ca:Buffer){
 if(!/^orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com(?![\s\S])/.test(host)||
    !['orio_base_wallet_dispatch_reader','orio_base_wallet_gas_stager'].includes(user)||
    createHash('sha256').update(ca).digest('hex')!==metadataCaSha256)
  throw Error('Invalid wallet gas database TLS scope');
 const token=new Signer({hostname:host,port:5432,region:'us-east-1',username:user});
 const readOnly=user==='orio_base_wallet_dispatch_reader';
 const pool=new Pool({host,port:5432,database:'orio_base_ledger',user,password:()=>token.getAuthToken(),
  max:1,idleTimeoutMillis:30000,connectionTimeoutMillis:5000,query_timeout:8000,
  ssl:{ca:ca.toString('utf8'),rejectUnauthorized:true},
  options:'-c search_path=pg_catalog -c statement_timeout=6000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'+
   (readOnly?' -c default_transaction_read_only=on':'')});
 pool.on('error',()=>console.error('Private wallet gas database connection unavailable'));
 return pool;
}
