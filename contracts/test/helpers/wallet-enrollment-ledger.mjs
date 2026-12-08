import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {ControlLedger} from '../../../services/control-foundation/src/ledger.ts';
import {GasControls,gasAccounts} from '../../../services/control-foundation/src/gas-controls.ts';

const control=new URL('../../../services/control-foundation/',import.meta.url);
const {Pool}=createRequire(new URL('package.json',control))('pg');

export async function createWalletEnrollmentLedger(test){
 const url=new URL(process.env.ORIO_TEST_DATABASE_URL??'about:blank');
 if(url.protocol!=='postgresql:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.username!=='postgres'||
  url.pathname!=='/orio_test'||url.search||url.hash)throw Error('Use the isolated local PostgreSQL test harness');
 const root=new Pool({connectionString:url.href});
 const database='orio_test_gas_'+randomUUID().replaceAll('-',''),role=database+'_rt';
 let pool,created=false;
 test.after(async()=>{
  try{
   await pool?.end();
   if(created){
    await root.query('DROP DATABASE '+database);
    await root.query('DROP ROLE IF EXISTS '+role);
   }
  }finally{await root.end();}
 });
 await root.query('CREATE DATABASE '+database);
 created=true;
 url.pathname='/'+database;
 pool=new Pool({connectionString:url.href});
 for(const migration of ['001_ledger','008_gas_controls','009_gas_execution_bindings','018_protected_gas_signing',
  '028_base_recovery_relay_local_receipts','029_base_recovery_relay_local_prepare','032_base_company_bundle_local_close',
  '033_base_company_bundle_local_submission','038_base_wallet_enrollment_local_submission']){
  const directory=Number(migration.slice(0,3))<20?'migrations':'pending-migrations';
  const sql=await readFile(new URL(directory+'/'+migration+'.sql',control),'utf8');
  await pool.query(sql.replaceAll('orio_ledger_runtime',role));
 }
 const ledger=new ControlLedger(pool),controls=new GasControls(pool),funding='100000000';
 const now=async()=>((await pool.query('SELECT clock_timestamp() AS time')).rows[0].time).getTime();
 const fundAndReserve=async(quote,authorization)=>{
  const accounts=gasAccounts(quote),cash='wallet_enrollment_cash_fixture',capital='wallet_enrollment_capital_fixture';
  for(const [id,asset,normalSide] of [[accounts.prepaid,quote.paymentAsset,'credit'],[cash,quote.paymentAsset,'debit'],
   [accounts.ethAvailable,'native:8453:ETH','debit'],[capital,'native:8453:ETH','credit']])
   await ledger.createAccount({id,asset,normalSide,allowNegative:false});
  await ledger.post({idempotencyKey:'fund_wallet_enrollment',externalRef:'wallet-enrollment-fixture',description:'Synthetic gas funding',postings:[
   {accountId:accounts.prepaid,side:'credit',units:funding},{accountId:cash,side:'debit',units:funding},
   {accountId:accounts.ethAvailable,side:'debit',units:funding},{accountId:capital,side:'credit',units:funding},
  ]});
  await controls.reserve(quote,authorization);
 };
 const balance=async account=>(await ledger.balances()).find(row=>row.id===account)?.units??'0';
 return {ledger,controls,now,fundAndReserve,balance,funding};
}
