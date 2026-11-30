import {id,Interface,Signature,TypedDataEncoder,verifyTypedData} from 'ethers';
import {observeBaseWalletRecovery} from './base-wallet-recovery-status.mjs';
import {gasDigest,gasUnits,quoteGas,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';

const asset='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const relayAbi=new Interface(['function finalizeRecoveryFor(bytes32 proposal,uint256 revision,uint256 nonce,uint48 validUntil,address relayer)']);
const account=x=>typeof x==='string'&&/^0x[0-9a-f]{40}(?![\s\S])/.test(x)&&BigInt(x)!==0n;
const fields=['proposal','callHash','quoteDigest','contractSetDigest','enrollmentDigest','recoveryNonce','ownerRevision',
 'relayer','paymentAsset','maximumPaymentUnits','maximumNetworkWei','validUntil'];
const types={RecoveryGasConsent:fields.map((name,i)=>({name,
 type:i<5||name==='paymentAsset'?'bytes32':name==='relayer'?'address':name==='validUntil'?'uint48':'uint256'}))};
function nowValue(now){
 const time=Date.parse(now);
 if(!Number.isFinite(time)||new Date(time).toISOString()!==now)throw Error('Invalid recovery relay clock');
 return time;
}
function expirySeconds(expiresAt,now){
 const time=nowValue(now),expiry=Math.floor(Date.parse(expiresAt)/1000);
 if(!Number.isSafeInteger(expiry)||expiry<=Math.floor(time/1000)||BigInt(expiry)>=1n<<48n)
  throw Error('Recovery consent expires before execution');
 return String(expiry);
}
function intentFrom(status,relayer,validUntil){
 if(status.state!=='READY_AT_CHECKPOINT'||status.oldOwnerExecutionFrozen!==true||!status.pending||
  status.pending.replacementHasCode!==false||status.relayGuardVersion!=='1'||!account(relayer)||
  [status.account,status.owner,status.pending.nextOwner].includes(relayer))
  throw Error('Recovery relay requires a ready pending proposal, distinct relayer and EOA replacement');
 const action={chainId:'8453',account:status.account,previousOwner:status.owner,relayer,proposal:status.pending.authorization,
  ownerRevision:status.ownerRevision,recoveryNonce:status.recoveryNonce,readyAt:status.pending.readyAt,
  payer:status.pending.nextOwner,contractSetDigest:status.contractSetDigest,enrollmentDigest:status.enrollmentSha256,
  validUntil,target:status.account,value:'0',data:relayAbi.encodeFunctionData('finalizeRecoveryFor',
   [status.pending.authorization,status.ownerRevision,status.recoveryNonce,validUntil,relayer])};
 return {...action,actionDigest:gasDigest(['ORIO-BASE-RECOVERY-RELAY/v1',action]),
  callDigest:gasDigest(['ORIO-RECOVERY-FINALIZE-CALL/v1',action.target,action.value,action.data]),
  transactionId:`base-recovery:${action.account}:${action.recoveryNonce}`,operationId:'finalize-recovery'};
}
function consent(intent,quote,now){
 validateGasQuote(quote,now);
 if(quote.chainId!=='8453'||quote.ownerRef!==intent.payer||quote.transactionId!==intent.transactionId||
  quote.action!=='OTHER'||quote.actionDigest!==intent.actionDigest||quote.paymentMethod!=='PREPAID'||
  quote.paymentKind!=='STABLECOIN'||quote.paymentAsset!==asset||quote.operations.length!==1||
  quote.operations[0].operationId!==intent.operationId||quote.operations[0].callDigest!==intent.callDigest||
  gasUnits(quote.maximumPaymentUnits,true)>=1n<<256n||gasUnits(quote.maximumNetworkWei,true)>=1n<<256n)
  throw Error('Recovery quote does not cover the exact pending proposal and payer');
 const expiry=expirySeconds(quote.expiresAt,now);
 if(expiry!==intent.validUntil)throw Error('Recovery quote and guarded call deadlines differ');
 const domain={name:'ORIO Recovery Gas Consent',version:'1',chainId:8453,verifyingContract:intent.account};
 const value={proposal:intent.proposal,callHash:'0x'+intent.callDigest,quoteDigest:'0x'+quote.digest,
  contractSetDigest:'0x'+intent.contractSetDigest,enrollmentDigest:'0x'+intent.enrollmentDigest,
  recoveryNonce:intent.recoveryNonce,ownerRevision:intent.ownerRevision,relayer:intent.relayer,paymentAsset:id(asset),
  maximumPaymentUnits:quote.maximumPaymentUnits,maximumNetworkWei:quote.maximumNetworkWei,validUntil:expiry};
 return {domain,types:structuredClone(types),value,digest:TypedDataEncoder.hash(domain,types,value)};
}
async function read(input,now){
 return observeBaseWalletRecovery({...input,nowSeconds:Math.floor(nowValue(now)/1000)});
}

/** Dedicated native relayer intent, never an ERC-4337 operation from the frozen wallet.
 * The trusted caller must authenticate fee and rate evidence before supplying it. */
export async function quoteBaseRecoveryRelay({recovery,relayer,fee,rate,now}){
 const intent=intentFrom(await read(recovery,now),relayer,expirySeconds(fee.expiresAt,now));
 const quote=quoteGas({transactionId:intent.transactionId,ownerRef:intent.payer,chainId:'8453',action:'OTHER',
  actionDigest:intent.actionDigest,paymentAsset:asset,paymentKind:'STABLECOIN',paymentMethod:'PREPAID',
  rate,estimatedAt:fee.estimatedAt,expiresAt:fee.expiresAt,
  operations:[{operationId:intent.operationId,callDigest:intent.callDigest,executionGasLimit:fee.executionGasLimit,
   maxFeePerGasWei:fee.maxFeePerGasWei,l1DataFeeCapWei:fee.l1DataFeeCapWei,otherNetworkFeeCapWei:fee.otherNetworkFeeCapWei}]},now);
 return {status:'UNSIGNED_BASE_RECOVERY_RELAY_CONSENT',intent,quote,consent:consent(intent,quote,now),
  ledgerReserved:false,submitted:false,financialExecutionEnabled:false};
}

/** Re-read the proposal before accepting the separate EOA payer's consent.
 * Returns a reservation input, not a reservation, relay authorization or transaction. */
export async function verifyBaseRecoveryRelayConsent({recovery,relayer,quote,signature,now}){
 const intent=intentFrom(await read(recovery,now),relayer,expirySeconds(quote.expiresAt,now));
 const authorization=verifyRecoveryQuoteSignature(intent,quote,signature,now);
 return {status:'BASE_RECOVERY_PAYER_CONSENT_VERIFIED',intent,quote,authorization,consentVerifiedAt:now,
  ledgerReserved:false,relayerFundedVerified:false,submitted:false,financialExecutionEnabled:false};
}

function verifyRecoveryQuoteSignature(intent,quote,signature,now){
 const message=consent(intent,quote,now);
 if(typeof signature!=='string'||!/^0x[0-9a-fA-F]{130}(?![\s\S])/.test(signature))
  throw Error('Malformed recovery payer signature');
 const canonical=Signature.from(signature).serialized;
 if(verifyTypedData(message.domain,message.types,message.value,canonical).toLowerCase()!==intent.payer)
  throw Error('Recovery quote consent must come from the separately funded replacement owner');
 return {ownerRef:intent.payer,quoteDigest:quote.digest,actionDigest:intent.actionDigest,
  maximumPaymentUnits:quote.maximumPaymentUnits,authorizationDigest:gasDigest(['ORIO-BASE-RECOVERY-CONSENT/v1',message.digest,canonical])};
}

/** Historical signature validation only; accepts no current-status inference. */
export function verifyArchivedBaseRecoveryConsent({intent,quote,signature,now}){
 if(!intent||![intent.account,intent.previousOwner,intent.payer].every(account)||
  new Set([intent.account,intent.previousOwner,intent.payer]).size!==3||
  !/^0x[0-9a-f]{64}(?![\s\S])/.test(intent.proposal)||
  BigInt(intent.proposal)===0n||
  ![intent.contractSetDigest,intent.enrollmentDigest].every(x=>typeof x==='string'&&/^[0-9a-f]{64}(?![\s\S])/.test(x))||
  gasUnits(intent.recoveryNonce,true)<=gasUnits(intent.ownerRevision)||gasUnits(intent.readyAt,true)>=1n<<48n||
  gasUnits(intent.readyAt)*1000n>BigInt(nowValue(now)))
  throw Error('Invalid archived guarded recovery intent');
 const reconstructed=intentFrom({state:'READY_AT_CHECKPOINT',oldOwnerExecutionFrozen:true,relayGuardVersion:'1',
  account:intent.account,owner:intent.previousOwner,ownerRevision:intent.ownerRevision,recoveryNonce:intent.recoveryNonce,
  contractSetDigest:intent.contractSetDigest,enrollmentSha256:intent.enrollmentDigest,
  pending:{nextOwner:intent.payer,readyAt:intent.readyAt,authorization:intent.proposal,replacementHasCode:false}},
  intent.relayer,expirySeconds(quote.expiresAt,now));
 if(gasDigest(reconstructed)!==gasDigest(intent))throw Error('Archived recovery intent changed');
 return verifyRecoveryQuoteSignature(reconstructed,quote,signature,now);
}
