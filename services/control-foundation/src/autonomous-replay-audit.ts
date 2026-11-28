import type { PoolClient } from 'pg';
import { qualificationSettlement as settlement } from './autonomous-replay-fixture.ts';
import { gasDigest } from './gas-policy.ts';
import { ControlLedger } from './ledger.ts';
import type { Checkpoint } from './ledger.ts';

const facts = [
  ['0xdf85b8a7245fcb236cd357988357eb66944146b51bf3ba7dadb47a0b373fa88b','60','b8aa3613a35efa15359b8c356991cf37bd435b87e8895f3098159fb4d5604740'],
  ['0xf14b6e883e0b2ceee6dc0667f4ac909c7c4400d5e04f34b88a5d3e83880c4877','12','5fc5babe0ce5172ea42c7c041b9e5d9b89b2eb69972745babae04e9d3a68d5dc'],
  [settlement.payout.transactionHash,settlement.payout.logIndex,'d4121600d3881bdfb9548bdcabaf081d4590b5232cdc15d04cac526e4759bb7a'],
] as const;
const expectedBalances = { reserve:'8908000', company:'102000', claims:'0' };
const asset = `erc20:84532:${settlement.deployment.master}`;
const account = (label:string) => 'aut_'+gasDigest([settlement.deployment.id,asset,label]);

/** Audit the fixed, completed Sepolia replay using a single consistent PostgreSQL snapshot.
 * Expected fact hashes come from the independently collected two-provider qualification evidence. */
export async function auditAutonomousQualificationReplay(client:PoolClient, checkpoint?:Checkpoint) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout='15s'");
    const identity = (await client.query<{database:string;direct_auditor:boolean}>(`SELECT
      current_database() AS database, current_user=session_user AND
      current_user IN ('orio_qualification_admin','postgres') AS direct_auditor`)).rows[0];
    if(identity?.database!=='orio_control_qualification'||!identity.direct_auditor)throw Error('Unexpected replay audit database or login');
    const deployments = (await client.query(`SELECT id,configuration,version::text,pending_units::text,
      company_units::text,block_number::text,log_index::text,state
      FROM orio_autonomous.deployments`)).rows;
    const d=deployments[0];
    if(deployments.length!==1||d?.id!==settlement.deployment.id||gasDigest(d.configuration)!==gasDigest(settlement.deployment)||
      d.version!=='2'||d.pending_units!==expectedBalances.claims||d.company_units!==expectedBalances.company||
      d.state?.reserveMasterUnits!==expectedBalances.reserve||d.block_number!==settlement.payout.blockNumber||d.log_index!==settlement.payout.logIndex)
      throw Error('Unexpected qualification settlement checkpoint');
    const recorded = (await client.query(`SELECT f.external_ref,f.deployment_id,f.proof,
      f.journal_sequence::text,j.external_ref AS journal_ref FROM orio_autonomous.facts f
      LEFT JOIN orio_ledger.journals j ON j.sequence=f.journal_sequence
      WHERE f.journal_sequence IS NOT NULL ORDER BY f.journal_sequence LIMIT 4`)).rows;
    if(recorded.length!==facts.length||facts.some(([tx,index,hash],i)=>{
      const fact=recorded[i],ref=`eip155:84532/tx:${tx}/log:${index}`;
      return !fact||fact.deployment_id!==d.id||fact.journal_sequence!==String(i+1)||fact.external_ref!==ref||
        fact.journal_ref!==ref||gasDigest(fact.proof)!==hash;
    }))throw Error('Unexpected qualification receipt proof or journal linkage');
    const redemption=recorded[1]!.proof,recipient=recorded[2]!.proof.recipient;
    if(d.state.masterAssetId!==asset||d.state.electionId!=='autonomous:fixed-master'||d.state.masterDecimals!==6||
       d.state.phase!=='ACTIVE'||d.state.cycle!==redemption.cycle||d.state.supplyAtoms!==redemption.supplyAtoms||
       d.state.priceUsd36?.numerator!==redemption.referencePriceUsd36||d.state.priceUsd36?.denominator!=='1'||
       d.state.roundingUsd36?.numerator!=='5'||d.state.roundingUsd36?.denominator!=='1')
      throw Error('Qualification monetary state disagrees with the redemption proof');
    const quiet=(await client.query(`SELECT external_ref,deployment_id,proof FROM orio_autonomous.facts
      WHERE journal_sequence IS NULL LIMIT 2201`)).rows;
    if(quiet.length+facts.length>2200)throw Error('Qualification scan evidence exceeds the invocation bound');
    const integer=/^(0|[1-9][0-9]{0,77})$/;
    const emptyIndex=((1n<<256n)-1n).toString();
    const expectedClaims=new Map<string,string>();
    const positions=recorded.map((f,i)=>{
      const p=f.proof,index=i===2?p.logIndex:p.checkpointLogIndex;
      const indexes=i===2?[p.transferLogIndex,p.logIndex]:p.receiptIndexes;
      for(const n of indexes)expectedClaims.set(`eip155:84532/tx:${p.transactionHash}/log:${n}`,'autonomous:'+d.id);
      return {block:BigInt(p.blockNumber),index:String(index),empty:false,proof:p};
    });
    for(const f of quiet){
      const p=f.proof,ref=`eip155:84532/autonomous:${d.id}/empty-through:${p?.throughBlock}`;
      if(f.deployment_id!==d.id||p?.kind!=='EMPTY_RANGE'||typeof p.throughBlock!=='string'||!integer.test(p.throughBlock)||
         typeof p.blockHash!=='string'||!/^0x[0-9a-f]{64}$/.test(p.blockHash)||f.external_ref!==ref)
        throw Error('Unexpected qualification quiet range');
      expectedClaims.set(ref,'autonomous-empty:'+d.id);
      positions.push({block:BigInt(p.throughBlock),index:emptyIndex,empty:true,proof:p});
    }
    positions.sort((a,b)=>a.block!==b.block?(a.block<b.block?-1:1):(BigInt(a.index)<BigInt(b.index)?-1:BigInt(a.index)>BigInt(b.index)?1:0));
    let block=BigInt(settlement.deployment.deploymentBlock),index='-1';
    for(const p of positions){
      if(p.block<block||p.block-block>199n||p.block===block&&BigInt(p.index)<=BigInt(index)||
         p.empty&&(p.proof.fromBlock!==String(block)||p.proof.afterLog!==index))
        throw Error('Qualification scan history has a cursor gap or conflict');
      block=p.block;index=p.index;
    }
    if(String(block)!==d.block_number||index!==d.log_index)throw Error('Qualification scan does not end at the payout');
    const claims=(await client.query(`SELECT external_ref,consumer,operation_id FROM orio_settlement.receipt_claims
      LIMIT 6601`)).rows;
    if(claims.length!==expectedClaims.size||claims.some(c=>c.consumer!=='monetary'||expectedClaims.get(c.external_ref)!==c.operation_id))
      throw Error('Unexpected qualification receipt ownership');
    const mappings=[['reserve_cash',expectedBalances.reserve],['company_cash',expectedBalances.company],['claim_cash',expectedBalances.claims],
      ['backing',expectedBalances.reserve],['company_revenue',expectedBalances.company],['claim_due:'+recipient,expectedBalances.claims]] as const;
    const balances=(await client.query(`SELECT id,asset,units::text,allow_negative FROM orio_ledger.balances
      WHERE id=ANY($1::text[])`,[mappings.map(([label])=>account(label))])).rows;
    if(balances.length!==mappings.length||mappings.some(([label,units])=>{
      const row=balances.find(b=>b.id===account(label));
      return !row||row.asset!==asset||row.allow_negative!==false||row.units!==units;
    }))throw Error('Unexpected qualification cash or backing balances');
    const ledger=await ControlLedger.verifySnapshot(client,checkpoint);
    if(!ledger.ok||ledger.head.sequence!=='3')throw Error('Qualification ledger integrity or checkpoint verification failed');
    await client.query('ROLLBACK');
    return { status:'EXACT_SEPOLIA_REPLAY_AUDITED' as const,chainId:'84532',version:d.version,
      settledThrough:{blockNumber:d.block_number,logIndex:d.log_index},financialFacts:3,quietRanges:quiet.length,ledgerHead:ledger.head,
      balances:expectedBalances,priorCheckpointVerified:checkpoint!==undefined,financialExecutionEnabled:false };
  }catch(error){await client.query('ROLLBACK');throw error;}
}
