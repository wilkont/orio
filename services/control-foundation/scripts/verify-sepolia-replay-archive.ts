import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open,writeFile } from 'node:fs/promises';
import { HttpsChainReader } from '../src/chain-rpc.ts';
import { chainObject,chainQuantity } from '../src/chain-evidence.ts';
import { verifyAutonomousClaim,verifyAutonomousExecution } from '../src/finalized-autonomous.ts';
import { qualificationSettlement } from '../src/autonomous-replay-fixture.ts';
import { gasDigest } from '../src/gas-policy.ts';

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const natural=/^(0|[1-9][0-9]{0,77})(?![\s\S])/;
const tx=/^0x[0-9a-f]{64}(?![\s\S])/;
async function readArchive(path:string,expected:string){
 if(!/^[0-9a-f]{64}(?![\s\S])/.test(expected))throw Error('Missing archive digest');
 const handle=await open(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  const info=await handle.stat();
  if(!info.isFile()||!info.size||info.size>128*1024)throw Error('Invalid bounded archive');
  const bytes=Buffer.alloc(info.size+1);
  let offset=0;
  while(offset<bytes.length){
   const part=await handle.read(bytes,offset,bytes.length-offset,offset);
   if(!part.bytesRead)break;
   offset+=part.bytesRead;
  }
  const content=bytes.subarray(0,offset);
  if(offset!==info.size||sha(content)!==expected)throw Error('Archive does not match expected SHA-256');
  return chainObject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(content)));
 }finally{await handle.close();}
}
const number=(v:unknown)=>{if(typeof v!=='string'||!natural.test(v))throw Error('Malformed archived quantity');return BigInt(v);};
const hash=(v:unknown)=>{if(typeof v!=='string'||!tx.test(v))throw Error('Malformed archived transaction reference');return v;};
const archivedFact=(v:unknown)=>chainObject(v);

const [settlementFile,settlementSha,replayFile,replaySha,output]=process.argv.slice(2);
try{
 if(process.argv.length!==7||!settlementFile||!settlementSha||!replayFile||!replaySha||!output?.endsWith('.json'))
  throw Error('Provide both private archive files, exact SHA-256 values, and a new output path');
 const [settlement,replay]=await Promise.all([readArchive(settlementFile,settlementSha),readArchive(replayFile,replaySha)]);
 const deployment=qualificationSettlement.deployment;
 if(settlement.scope!=='Synthetic Base Sepolia chain receipts'||settlement.productionQualified!==false||
    replay.execution!=='isolated local Docker PostgreSQL'||replay.hostedImporterDeployment!==false||
    replay.chainId!==deployment.chainId||replay.ledgerVerified!==true||replay.journals!==3||
    !Array.isArray(replay.facts)||replay.facts.length!==3)throw Error('Archive does not describe the isolated Sepolia rehearsal');
 const saved=[chainObject(settlement.purchase),chainObject(settlement.redemption),chainObject(settlement.payout)];
 const refs=saved.map((fact,i)=>{
  const hashValue=hash(fact.transactionHash),logIndex=i===2?fact.logIndex:fact.checkpointLogIndex;
  return {hash:hashValue,logIndex:String(number(logIndex))};
 });
 const payout=refs[2]!;
 if(payout.hash!==qualificationSettlement.payout.transactionHash||payout.logIndex!==qualificationSettlement.payout.logIndex)
  throw Error('Archive does not match the pinned final payout');
 const labels=['official-base-sepolia','publicnode-base-sepolia'];
 const [first,second]=['https://sepolia.base.org','https://base-sepolia-rpc.publicnode.com']
  .map((endpoint,i)=>new HttpsChainReader({sourceId:labels[i]!,endpoint,timeoutMs:12_000})) as [HttpsChainReader,HttpsChainReader];
 const [purchase,redemption,claim]=await Promise.all([
  verifyAutonomousExecution(first,second,deployment,refs[0]!.hash,refs[0]!.logIndex),
  verifyAutonomousExecution(first,second,deployment,refs[1]!.hash,refs[1]!.logIndex),
  verifyAutonomousClaim(first,second,deployment,payout.hash,payout.logIndex),
 ]);
 const verified=[purchase,redemption,claim];
 for(const [i,row] of replay.facts.map(archivedFact).entries()){
  const {hash:reference,logIndex}=refs[i]!;
  if(row.external_ref!==`eip155:84532/tx:${reference}/log:${logIndex}`||row.journal_sequence!==String(i+1)||
   gasDigest(row.proof)!==gasDigest(verified[i])||gasDigest(saved[i])!==gasDigest(verified[i]))
   throw Error('Archived receipt or local ledger fact does not match the finalized proof');
 }
 const b=chainObject(replay.balances),state=chainObject(replay.state);
 if(purchase.kind!=='0'||redemption.kind!=='1'||purchase.version!=='1'||redemption.version!=='2'||
  purchase.version!==redemption.previousVersion||claim.blockNumber!==qualificationSettlement.payout.blockNumber||
  number(purchase.blockNumber)>=number(redemption.blockNumber)||number(redemption.blockNumber)>=number(claim.blockNumber)||
  redemption.pendingClaims!==claim.units||b.reserve!==redemption.reserveMasterUnits||b.company!==redemption.companyUnits||
  b.claims!=='0'||state.version!==redemption.version||state.pending_units!=='0'||state.company_units!==redemption.companyUnits||
  state.block_number!==claim.blockNumber||state.log_index!==claim.logIndex||
  number(replay.finalizedAtImport)<number(claim.blockNumber))throw Error('Local replay terminal accounting does not match finalized Sepolia proof');
 const heights=await Promise.all([first,second].map(async reader=>
  chainQuantity(chainObject(await reader.request('eth_getBlockByNumber',['finalized',false])).number)));
 if(heights.some(height=>height<number(claim.blockNumber)))throw Error('Providers did not finalize the saved payout');
 await writeFile(output,JSON.stringify({status:'FINALIZED_SEPOLIA_RECEIPTS_MATCH_ARCHIVED_LOCAL_REPLAY',
  observedAtUtc:new Date().toISOString(),chainId:'84532',sources:labels,archiveDigests:{settlement:settlementSha,localReplay:replaySha},
  archivedJournals:3,initialActivityBlocks:verified.map(x=>x.blockNumber),finalizedHeights:heights.map(String),
  reserveTestAssetUnits:b.reserve,companyTestAssetUnits:b.company,pendingClaimTestAssetUnits:b.claims,
  hostedImporterVerified:false,signed:false,submitted:false,financialExecutionEnabled:false},null,2)+'\n',{flag:'wx',mode:0o600});
 console.log('Verified three finalized Base Sepolia receipts against the isolated local replay archive; no AWS or chain writes.');
}catch(error){
 console.error('Sepolia archive verification stopped: '+(error instanceof Error?error.message:'unknown error'));
 process.exitCode=1;
}
