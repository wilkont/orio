import { gasDigest } from './gas-policy.ts';
import { verifyBaseGasTreasuryDeposit } from './base-gas-treasury-funding.ts';

/** A trusted owner can review these exact verified inputs for disposable staging.
 * No SQL, authority change or financial operation is available to this preparer. */
export async function prepareBaseCompanyGasAccounting(input:Parameters<typeof verifyBaseGasTreasuryDeposit>[0]){
 const fact=await verifyBaseGasTreasuryDeposit(input);
 const after=BigInt(fact.entryPointDepositWei),wei=BigInt(fact.depositWei);
 if(wei<=0n||after<wei)throw Error('Invalid finalized company funding baseline');
 return {status:'UNSTAGED_COMPANY_GAS_ACCOUNTING_EVIDENCE' as const,observation:fact,
  command:{login:'orio_base_treasury_credit_worker',authorizationId:fact.authorizationId,authorizationDigest:fact.authorizationDigest,
   receiptRef:`eip155:8453/tx:${fact.transactionHash}/log:${fact.logIndex}`,evidenceDigest:gasDigest(fact),
   depositWei:fact.depositWei,depositBeforeWei:String(after-wei),depositAfterWei:String(after),
   executionFeeWei:fact.networkFees.executionWei,l1FeeWei:fact.networkFees.l1Wei,operatorFeeWei:fact.networkFees.operatorWei},
  ledgerPosted:false,financialExecutionEnabled:false};
}
