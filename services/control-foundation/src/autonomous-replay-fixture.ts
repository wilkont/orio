import type { AutonomousDeployment } from './finalized-autonomous.ts';

export const qualificationSettlement = {
 deployment:{
  id:'autonomous-q1',chainId:'84532',deploymentBlock:'63172720',masterDecimals:6,
  controller:'0x60d03014c3cbad5667c087310294e1577721739f',
  currency:'0xe03e56c535ce827980d6096be1cff7301c50351a',
  vault:'0x672ebf4808d62f2cbe8e5a37b20a9f1b2be66243',
  master:'0xbc13eeebbcf9879312c13de3a0db194f3289fbcf',
  claims:'0x5393a03b3925a39aacdca22883aa04d644133378',
  companyRecipient:'0xb1e1d791a518931042fed65778a2f8e11938eae1',
 },
 payout:{transactionHash:'0xaf96a1cf78c6c09f98169175dff79bc0f4dbe703bde69aefcd34fba449fe701a',logIndex:'6',blockNumber:'63541137',journalSequence:'3'},
} as const;

export const qualificationFacts = [
 {state:'EXECUTION_IMPORTED',blockNumber:'63540790',transactionHash:'0xdf85b8a7245fcb236cd357988357eb66944146b51bf3ba7dadb47a0b373fa88b',
  logIndex:'60',proofDigest:'b8aa3613a35efa15359b8c356991cf37bd435b87e8895f3098159fb4d5604740'},
 {state:'EXECUTION_IMPORTED',blockNumber:'63541125',transactionHash:'0xf14b6e883e0b2ceee6dc0667f4ac909c7c4400d5e04f34b88a5d3e83880c4877',
  logIndex:'12',proofDigest:'5fc5babe0ce5172ea42c7c041b9e5d9b89b2eb69972745babae04e9d3a68d5dc'},
 {state:'CLAIM_IMPORTED',...qualificationSettlement.payout,
  proofDigest:'d4121600d3881bdfb9548bdcabaf081d4590b5232cdc15d04cac526e4759bb7a'},
] as const;

export const maximumQuietReplayBatchSteps=4;

export function isQualificationSettlementDeployment(deployment:AutonomousDeployment):boolean{
 return Object.entries(qualificationSettlement.deployment).every(([key,value])=>deployment[key as keyof AutonomousDeployment]===value);
}
