import { AbiCoder, Interface, getAddress, keccak256, sha256 } from 'ethers';
import { quoteGas } from '../../services/control-foundation/src/gas-policy.ts';
import { baseAutonomousWallet } from './autonomous-wallet.mjs';
import { prepareGasPermit } from './gas-permit.mjs';
import { applyBaseFeeTerms,bindBaseWalletFeeBasis } from '../../services/control-foundation/src/base-network-fees.ts';
import { bindCompanyBaseBundleQuote } from '../../services/control-foundation/src/base-company-bundle-fees.ts';
import { previewBasePurchase } from './base-wallet-purchase-state.mjs';
import { bindPimlicoBaseWalletFees } from './base-wallet-pimlico-fees.mjs';

const accountAbi=new Interface(['function executeBatch((address target,uint256 value,bytes data)[] calls)']);
const entryPoint='0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
const operationNames={
 PURCHASE:'PURCHASE',TRANSFER:'TRANSFER',REDEMPTION_ADMISSION:'REDEMPTION',REDEMPTION_SETTLEMENT:'REDEMPTION',
 REDEMPTION_CLAIM:'REDEMPTION',REDEMPTION_CANCEL:'REDEMPTION',REDEMPTION_RELEASE:'REDEMPTION',
};
const canonicalAddress=value=>getAddress(value).toLowerCase();

/** Server-side unsigned wallet preparation. Sources are the finalized
 * activation verifier, authenticated wallet identity, and the private gas
 * estimator. No provider calls, reservation, gas sponsorship or signature. */
export function prepareBaseWalletAction(verified,account,phase,input){
 const wallet=baseAutonomousWallet(verified),roles=new Map(verified.runtime.contracts.map(contract=>[contract.role,contract.address]));
 const sender=canonicalAddress(account),paymaster=roles.get('paymaster'),factory=roles.get('wallet-factory');
 if(sender==='0x'+'0'.repeat(40)||roles.get('entry-point')!==entryPoint||!paymaster||!factory||
  new Set([sender,entryPoint,paymaster,factory]).size!==4)
  throw Error('Trusted Base wallet gas deployment required');
 let plan;
 switch(phase){
  case 'PURCHASE':plan=wallet.purchase(input);break;
  case 'TRANSFER':plan=wallet.transfer(input);break;
  case 'REDEMPTION_ADMISSION':
   if(canonicalAddress(input.consent.message.owner)!==sender)throw Error('Withdrawal consent is not for the authenticated wallet');
   plan=wallet.admission(input.consent,input.signature);break;
  case 'REDEMPTION_SETTLEMENT':plan=wallet.settlement();break;
  case 'REDEMPTION_CLAIM':plan=wallet.claim(input.recipient);break;
  case 'REDEMPTION_CANCEL':plan=wallet.cancel(input.requestId);break;
  case 'REDEMPTION_RELEASE':plan=wallet.release(input.requestId);break;
  default:throw Error('Unknown Base wallet phase');
 }
 const callData=accountAbi.encodeFunctionData('executeBatch',[plan.calls]);
 const callDigest=sha256(callData).slice(2);
 const actionDigest=keccak256(AbiCoder.defaultAbiCoder().encode(
  ['string','uint256','bytes32','bytes32','bytes32','address','address','address','address','bytes32','bytes32'],
  ['ORIO-BASE-WALLET-ACTION/v2',8453,'0x'+verified.runtime.contractSetDigest,verified.approvalSetDigest,verified.openingEvidenceDigest,sender,entryPoint,
   paymaster,factory,plan.actionDigest,'0x'+callDigest])).slice(2);
 return {chainId:'8453',phase,action:operationNames[phase],sender,entryPoint,paymaster,factory,actionDigest,callDigest,callData,
  contractSetDigest:verified.runtime.contractSetDigest,approvalSetDigest:verified.approvalSetDigest,
  bundledCalls:plan.calls.length};
}

/** Rebuild the action with admitted inputs. Reject a gas estimate from a
 * different release, wallet, phase, sponsor, or ERC-4337 batch. */
export function quoteBaseWalletAction({verified,account,phase,input,estimate,charge,now,purchaseState,companyRelayer}){
 const action=prepareBaseWalletAction(verified,account,phase,input);
 const purchase=phase==='PURCHASE'?previewBasePurchase(verified,purchaseState,input):null;
 for(const name of ['chainId','sender','entryPoint','paymaster','factory','actionDigest','callDigest'])
  if(estimate[name]!==action[name])throw Error('Gas estimate does not cover the exact wallet operation');
 const checkpoint=verified.runtime.blockTimestamp,current=Date.parse(now);
 if(typeof checkpoint!=='string'||!/^[1-9][0-9]{0,15}(?![\s\S])/.test(checkpoint)||!Number.isFinite(current)||
  BigInt(checkpoint)>BigInt(Math.floor(current/1000))||BigInt(Math.floor(current/1000))-BigInt(checkpoint)>3600n)
  throw Error('Wallet launch checkpoint is stale or in the future');
 // This adapter only supports the already-qualified prepaid ledger flow.
 // A future proceeds/additional balance adapter must not be implied by a quote.
 if(charge.paymentMethod!=='PREPAID')throw Error('Base candidate requires prepaid gas accounting');
 const fees=applyBaseFeeTerms(estimate.feeObservation,estimate.feePolicy,Math.floor(current/1000));
 if(BigInt(estimate.feeObservation.unsignedBundleBytes)<=BigInt((action.callData.length-2)/2)||
  Date.parse(estimate.expiresAt)>(Number(estimate.feeObservation.blockTimestamp)+60)*1000)
  throw Error('Bundle size or quote expiry is outside the admitted fee basis');
 const pricedAction=purchase?keccak256(AbiCoder.defaultAbiCoder().encode(
  ['string','bytes32','bytes32'],['ORIO-BASE-PRICED-PURCHASE/v1','0x'+action.actionDigest,'0x'+purchase.digest])).slice(2):action.actionDigest;
 const feeBasisDigest=estimate.pimlicoFeeObservation===undefined?fees.basisDigest:
  bindPimlicoBaseWalletFees(estimate.pimlicoFeeObservation,fees.basisDigest,estimate.feePolicy,current,Date.parse(estimate.expiresAt));
 const relayer=companyRelayer===undefined?undefined:canonicalAddress(companyRelayer);
 if(relayer!==undefined&&(fees.attribution!=='SEPARATE'||fees.l1DataFeeCapWei==='0'||
  ['0x'+'0'.repeat(40),action.sender,action.entryPoint,action.paymaster,action.factory].includes(relayer)))
  throw Error('Invalid company relayer or fee attribution for the wallet quote');
 if(relayer!==undefined&&BigInt(estimate.feeObservation.outerGasLimit)>BigInt(fees.executionGasLimit))
  throw Error('Company bundle outer gas limit exceeds the authorized execution envelope');
 const quotedActionDigest=relayer===undefined?bindBaseWalletFeeBasis(pricedAction,feeBasisDigest):
  bindCompanyBaseBundleQuote(pricedAction,feeBasisDigest,relayer);
 const quote=quoteGas({transactionId:charge.transactionId,ownerRef:action.sender,chainId:action.chainId,
  action:action.action,actionDigest:quotedActionDigest,paymentAsset:charge.paymentAsset,paymentKind:charge.paymentKind,
  paymentMethod:charge.paymentMethod,rate:charge.rate,estimatedAt:estimate.estimatedAt,expiresAt:estimate.expiresAt,
  operations:[{operationId:estimate.operationId,callDigest:action.callDigest,executionGasLimit:fees.executionGasLimit,
   maxFeePerGasWei:fees.maxFeePerGasWei,l1DataFeeCapWei:fees.l1DataFeeCapWei,otherNetworkFeeCapWei:fees.otherNetworkFeeCapWei}]},now);
 return {status:'UNSIGNED_BASE_WALLET_QUOTE',action,quote,walletActionDigest:pricedAction,feeBasisDigest,
  ...(relayer?{companyRelayer:relayer}:{}),...(purchase?{purchase}:{}),ledgerReserved:false,submitted:false};
}

/** The reservation must come from GasControls.signingReservation. */
export function prepareReservedBaseWalletPermit(quoteInput,reservation,userOperation,revision){
 const {quote,action}=quoteBaseWalletAction(quoteInput);
 if(reservation.quote.digest!==quote.digest||userOperation.initCode!=='0x')
  throw Error('Base permit requires the committed quote and an existing wallet');
 const policy=quoteInput.estimate.feePolicy;
 if(userOperation.preVerificationGas!==policy.preVerificationGas||
  typeof userOperation.gasFees!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(userOperation.gasFees)||
  BigInt(userOperation.gasFees.slice(0,34))!==BigInt(policy.maxPriorityFeePerGasWei)||
  BigInt('0x'+userOperation.gasFees.slice(34))!==BigInt(policy.maxFeePerGasWei))
  throw Error('Base permit fee fields differ from the admitted estimate');
 return prepareGasPermit({quote:reservation.quote,operationId:quote.operations[0].operationId,
  reserveReceipt:reservation.reserveReceipt,entryPoint:action.entryPoint,paymaster:action.paymaster,
  userOperation,revision,now:quoteInput.now});
}
