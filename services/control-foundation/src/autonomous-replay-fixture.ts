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

export function isQualificationSettlementDeployment(deployment:AutonomousDeployment):boolean{
 return Object.entries(qualificationSettlement.deployment).every(([key,value])=>deployment[key as keyof AutonomousDeployment]===value);
}
