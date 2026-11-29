import type {PoolClient} from 'pg';
import {chainObject} from './chain-evidence.ts';
import {gasDigest} from './gas-policy.ts';
import {qualificationFacts,qualificationSettlement as fixture} from './autonomous-replay-fixture.ts';

const emptyIndex=((1n<<256n)-1n).toString();
const start=BigInt(fixture.deployment.deploymentBlock);
const quantity=(value:unknown)=> {
 if(typeof value!=='string'||!/^[1-9][0-9]{0,9}(?![\s\S])/.test(value))throw Error('Invalid test replay block');
 return BigInt(value);
};

/** Read the committed prefix, never a caller-supplied checkpoint. */
export async function readAutonomousReplayPrefix(client:PoolClient){
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  const identity=(await client.query(`SELECT current_database() AS db,current_user=session_user AND
    current_user='orio_autonomous_worker' AS worker`)).rows[0];
  if(identity?.db!=='orio_control_qualification'||identity.worker!==true)throw Error('Wrong test replay scope');
  const rows=(await client.query(`SELECT configuration,block_number::text,log_index::text
    FROM orio_autonomous.deployments WHERE id=$1`,[fixture.deployment.id])).rows;
  const saved=rows[0];
  if(rows.length!==1||gasDigest(saved.configuration)!==gasDigest(fixture.deployment))throw Error('Wrong fixed replay deployment');
  const items=(await client.query(`SELECT external_ref,proof,journal_sequence::text FROM orio_autonomous.facts
    WHERE deployment_id=$1 LIMIT 2201`,[fixture.deployment.id])).rows;
  if(items.length>2200)throw Error('Replay prefix exceeds qualification bounds');
  const positions=items.map(row=>{
   const proof=chainObject(row.proof);
   if(row.journal_sequence===null){
    const block=quantity(proof.throughBlock);
    if(proof.kind!=='EMPTY_RANGE'||typeof proof.blockHash!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(proof.blockHash)||
     row.external_ref!==`eip155:84532/autonomous:${fixture.deployment.id}/empty-through:${block}`)
     throw Error('Unexpected archive test replay quiet fact');
    return {block,index:emptyIndex,empty:true,proof};
   }
   const sequence=Number(row.journal_sequence),expected=qualificationFacts[sequence-1];
   if(!expected||row.journal_sequence!==String(sequence)||
    row.external_ref!==`eip155:84532/tx:${expected.transactionHash}/log:${expected.logIndex}`||
    gasDigest(proof)!==expected.proofDigest)throw Error('Unexpected test replay financial fact');
   return {block:BigInt(expected.blockNumber),index:expected.logIndex,empty:false,proof,sequence};
  });
  positions.sort((a,b)=>a.block===b.block?(BigInt(a.index)<BigInt(b.index)?-1:BigInt(a.index)>BigInt(b.index)?1:0):a.block<b.block?-1:1);
  let block=start,index='-1',completed=0;
  for(const position of positions){
   const next=qualificationFacts[completed];
   if(!next||position.block<block||position.block-block>199n||
    position.block===block&&BigInt(position.index)<=BigInt(index)||
    position.empty&&(position.block>=BigInt(next.blockNumber)||position.proof.fromBlock!==String(block)||position.proof.afterLog!==index)||
    !position.empty&&position.sequence!==completed+1)throw Error('Durable test replay prefix has a gap or unexpected event');
   block=position.block;index=position.index;
   if(!position.empty)completed++;
  }
  if(saved.block_number!==String(block)||saved.log_index!==index)throw Error('Durable test replay cursor differs from its facts');
  await client.query('ROLLBACK');
  return {state:'DURABLE_REPLAY_PREFIX' as const,throughBlock:String(block),logIndex:index,
   completedFinancialFacts:completed,durableSteps:positions.length,blockHash:positions.at(-1)?.proof.blockHash??null};
 }catch(error){await client.query('ROLLBACK');throw error;}
}
