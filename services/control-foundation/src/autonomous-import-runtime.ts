import {createHash} from 'node:crypto';
import {Signer} from '@aws-sdk/rds-signer';
import {Pool} from 'pg';
import {AutonomousImportWorker} from './autonomous-import-worker.ts';
import {AutonomousSettlement} from './autonomous-settlement.ts';
import {HttpsAutonomousReader,QualificationRpcUnavailable} from './chain-rpc.ts';
import {chainHash,chainObject,chainQuantity,ChainFinalityPending} from './chain-evidence.ts';
import {autonomousConfiguration} from './finalized-autonomous.ts';
import type {AutonomousDeployment,AutonomousReader} from './finalized-autonomous.ts';
import {metadataCaSha256,metadataHost} from './metadata-iam.ts';
import {isQualificationSettlementDeployment,maximumQuietReplayBatchSteps,qualificationSettlement} from './autonomous-replay-fixture.ts';
import {readAutonomousReplayPrefix} from './autonomous-replay-prefix.ts';

export const autonomousWorkerLogin='orio_autonomous_worker';
const database='orio_control_qualification';
const region='us-east-1';

type QualificationFailureStage='db_cursor'|'db_progress'|'db_iam_token'|'rpc_first'|'rpc_second';

/** Use only fixed labels. Never serialize the cause, endpoint, token, or query. */
export async function observeQualificationDependency<T>(stage:QualificationFailureStage,action:()=>Promise<T>,
 emit:(line:string)=>void=(line)=>console.warn(line)):Promise<T>{
 const record=(event:'ORIO_QUALIFICATION_DEPENDENCY_FAILED'|'ORIO_QUALIFICATION_TOKEN_REQUESTED'|'ORIO_QUALIFICATION_TOKEN_READY')=>{
  try{emit(JSON.stringify({event,stage}));}catch{/* Preserve the original outcome. */}
 };
 if(stage==='db_iam_token')record('ORIO_QUALIFICATION_TOKEN_REQUESTED');
 try{
  const result=await action();
  if(stage==='db_iam_token')record('ORIO_QUALIFICATION_TOKEN_READY');
  return result;
 }
 catch(cause){
  if(!(cause instanceof ChainFinalityPending))record('ORIO_QUALIFICATION_DEPENDENCY_FAILED');
  throw cause;
 }
}

function observedReader(reader:AutonomousReader,stage:'rpc_first'|'rpc_second'):AutonomousReader{
 return {sourceId:reader.sourceId,request:(method,params)=>observeQualificationDependency(stage,()=>reader.request(method,params))};
}

/** Private, fixed commands only; callers cannot supply any execution parameters. */
export function createAutonomousImportHandler(worker:Pick<AutonomousImportWorker,'step'>,verifyCommittedPayout?:()=>Promise<unknown>,
 readProgress?:()=>Promise<unknown>,allowReplayBatch=false){
 return async (event:unknown,context?:{getRemainingTimeInMillis:()=>number})=>{
  try {
   if(event===null||typeof event!=='object'||Object.getPrototypeOf(event)!==Object.prototype||
      Object.keys(event).length!==1||!Object.hasOwn(event,'action'))
    throw Error('Invalid importer invocation');
   const action=Reflect.get(event,'action');
   if(action==='step')return {ok:true,result:await worker.step()};
   if(action==='verify-committed-payout'&&verifyCommittedPayout)return {ok:true,result:await verifyCommittedPayout()};
   if(action==='read-replay-progress'&&readProgress)return {ok:true,result:await readProgress()};
   if(action==='replay-batch'&&allowReplayBatch){
    const steps:Awaited<ReturnType<AutonomousImportWorker['step']>>[]=[];
    for(let i=0;i<maximumQuietReplayBatchSteps;i++){
     const time=context?.getRemainingTimeInMillis();
     if(typeof time!=='number'||!Number.isFinite(time)||time<65_000)break;
     try{
      const step=await worker.step();
      steps.push(step);
      // Never pass the next monetary activity or continue on unavailable finality.
      if(step.state!=='EMPTY_ADVANCED')break;
     }catch(error){
      if(steps.length&&(error instanceof ChainFinalityPending||error instanceof QualificationRpcUnavailable))break;
      throw error;
     }
    }
    if(!steps.length)throw Error('Insufficient time for an isolated replay step');
    return {ok:true,result:{state:'BOUNDED_REPLAY_BATCH',steps}};
   }
   throw Error('Invalid importer invocation');
  } catch (error) {
   if(error instanceof ChainFinalityPending||error instanceof QualificationRpcUnavailable)
    return {ok:false,error:'AUTONOMOUS_IMPORT_REJECTED',retryable:true};
   // Provider endpoints and postgres diagnostics can contain private details.
   return {ok:false,error:'AUTONOMOUS_IMPORT_REJECTED'};
  }
 };
}

export function qualificationImportConfiguration(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const host=env.ORIO_DATABASE_HOST;
 if(env.AWS_REGION!==region||env.ORIO_AUTONOMOUS_MODE!=='SCOPED_SEPOLIA_IAM'||
    env.ORIO_DATABASE_NAME!==database||env.ORIO_DATABASE_USER!==autonomousWorkerLogin||
    !host||host===metadataHost||!/^orio-autonomous-qualification-[a-z0-9-]+\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/.test(host)||
    env.ORIO_DATABASE_URL!==undefined||env.PGPASSWORD!==undefined||env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||
    createHash('sha256').update(ca).digest('hex')!==metadataCaSha256)throw Error('Invalid qualification database configuration');
 try {
  const deployment=autonomousConfiguration(JSON.parse(env.ORIO_AUTONOMOUS_DEPLOYMENT??'null') as AutonomousDeployment);
  if(deployment.chainId!=='84532')throw Error('Wrong chain');
  const endpoints=[new URL(env.ORIO_AUTONOMOUS_RPC_FIRST??''),new URL(env.ORIO_AUTONOMOUS_RPC_SECOND??'')] as const;
  if(endpoints[0].hostname===endpoints[1].hostname)throw Error('Distinct provider hosts required');
  return {host,deployment,endpoints};
 } catch {
  throw Error('Invalid qualification deployment or providers');
 }
}

export function createQualificationAutonomousImporter(env:Readonly<Record<string,string|undefined>>,ca:Uint8Array){
 const {host,deployment,endpoints}=qualificationImportConfiguration(env,ca);
 const first=observedReader(new HttpsAutonomousReader({sourceId:'first',endpoint:endpoints[0].href},fetch,true),'rpc_first');
 const second=observedReader(new HttpsAutonomousReader({sourceId:'second',endpoint:endpoints[1].href},fetch,true),'rpc_second');
 const signer=new Signer({hostname:host,port:5432,username:autonomousWorkerLogin,region});
 const pool=new Pool({host,port:5432,database,user:autonomousWorkerLogin,
  password:()=>observeQualificationDependency('db_iam_token',()=>signer.getAuthToken()),max:1,
  ssl:{ca:Buffer.from(ca).toString('utf8'),rejectUnauthorized:true},
  idleTimeoutMillis:10_000,connectionTimeoutMillis:12_000,query_timeout:10_000,
  options:'-c search_path=pg_catalog -c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=40000 -c idle_session_timeout=20000'});
 pool.on('error',()=>console.error('Qualification importer database connection unavailable'));
 const target=new AutonomousSettlement(pool,first,second,deployment,'scoped');
 const cursor=()=>observeQualificationDependency('db_cursor',()=>target.cursor());
 // The public Base Sepolia RPC rejected larger eth_getLogs ranges during qualification.
 const worker=new AutonomousImportWorker(first,second,deployment,{
  cursor,importExecution:(...args)=>target.importExecution(...args),importClaim:(...args)=>target.importClaim(...args),
  importTransfer:(...args)=>target.importTransfer(...args),advanceEmptyHistory:(...args)=>target.advanceEmptyHistory(...args),
 },200n);
 if(!isQualificationSettlementDeployment(deployment))return createAutonomousImportHandler(worker);
 return createAutonomousImportHandler(worker,async()=>{
  const payout=qualificationSettlement.payout;
  const position=await cursor();
  if(position.blockNumber!==payout.blockNumber||position.logIndex!==payout.logIndex)throw Error('Payout probe requires the exact terminal cursor');
  const sequence=await target.importClaim(payout.transactionHash,payout.logIndex,true);
  if(sequence!==payout.journalSequence)throw Error('Unexpected committed payout journal');
  return {state:'COMMITTED_PAYOUT_REPLAYED',journalSequence:sequence};
 },async()=>{
  const progress=await observeQualificationDependency('db_progress',async()=>{
   const client=await pool.connect();
   try{return await readAutonomousReplayPrefix(client);}finally{client.release();}
  });
  if(progress.blockHash!==null){
   const height=BigInt(progress.throughBlock),hash=chainHash(progress.blockHash);
   await Promise.all([first,second].map(async source=>{
    const [chain,head,anchor]=await Promise.all([source.request('eth_chainId',[]),
     source.request('eth_getBlockByNumber',['finalized',false]),
     source.request('eth_getBlockByNumber',['0x'+height.toString(16),false])]);
    const finalized=chainObject(head),block=chainObject(anchor);
    if(chainQuantity(chain)!==84532n||chainQuantity(finalized.number)<height||
     chainQuantity(block.number)!==height||chainHash(block.hash)!==hash||
     chainQuantity(finalized.number)===height&&chainHash(finalized.hash)!==hash)
     throw Error('Durable replay checkpoint is not the agreed finalized block');
   }));
  }
  return progress;
 },true);
}
