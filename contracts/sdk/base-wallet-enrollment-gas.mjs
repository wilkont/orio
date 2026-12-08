import {id,Signature,TypedDataEncoder,verifyTypedData} from 'ethers';
import {chainAddress} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest,quoteGas,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';
import {prepareBaseWalletEnrollment} from './base-wallet-enrollment.mjs';

const asset='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const operationId='create-base-wallet';
const consentTypes={WalletEnrollmentGasConsent:[
 {name:'owner',type:'address'},{name:'account',type:'address'},{name:'relayer',type:'address'},
 {name:'callHash',type:'bytes32'},{name:'quoteDigest',type:'bytes32'},{name:'contractSetDigest',type:'bytes32'},
 {name:'initCodeHash',type:'bytes32'},{name:'paymentAsset',type:'bytes32'},
 {name:'maximumPaymentUnits',type:'uint256'},{name:'maximumNetworkWei',type:'uint256'},{name:'validUntil',type:'uint48'},
]};

async function inspectEnrollment(enrollment,relayer,now){
 const observedAt=Date.parse(now);
 if(!Number.isSafeInteger(observedAt)||new Date(observedAt).toISOString()!==now)throw Error('Invalid wallet enrollment quote clock');
 const {owner,account,guardians,contractSetDigest,initCodeHash,transaction,checkpoint}=await prepareBaseWalletEnrollment({
  ...enrollment,nowSeconds:Math.floor(observedAt/1000),
 });
 const sender=chainAddress(relayer);
 if(BigInt(sender)===0n||[transaction.to,owner,account,...guardians].includes(sender))
  throw Error('Wallet enrollment requires a distinct company relayer');
 const pin={blockHash:checkpoint.blockHash,requireCanonical:true};
 const ownerCode=await Promise.all([enrollment.first,enrollment.second].map(reader=>reader.request('eth_getCode',[owner,pin])));
 if(ownerCode.some(code=>code!=='0x'))throw Error('This enrollment gas consent requires an externally owned wallet payer');
 const intent={chainId:'8453',owner,account,relayer:sender,contractSetDigest,initCodeHash,transaction};
 return {...intent,transactionId:`base-wallet-enrollment:${account}`,actionDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT/v1',intent])};
}

function prepareConsent(intent,quote,now){
 const operation=quote.operations[0];
 if(quote.chainId!=='8453'||quote.ownerRef!==intent.owner||quote.transactionId!==intent.transactionId||
  quote.action!=='OTHER'||quote.actionDigest!==intent.actionDigest||quote.paymentMethod!=='PREPAID'||
  quote.paymentKind!=='STABLECOIN'||quote.paymentAsset!==asset||quote.operations.length!==1||
  operation.operationId!==operationId||operation.callDigest!==intent.transaction.callDigest)
  throw Error('Gas quote does not cover the exact wallet deployment');
 const expiresMs=Date.parse(quote.expiresAt);
 const validUntil=Math.floor(expiresMs/1000);
 if(validUntil<=Math.floor(Date.parse(now)/1000)||BigInt(validUntil)>=1n<<48n||
    BigInt(quote.maximumPaymentUnits)>=1n<<256n||BigInt(quote.maximumNetworkWei)>=1n<<256n)
  throw Error('Wallet deployment gas consent is expired or outside authorized bounds');
 const domain={name:'ORIO Wallet Enrollment Gas Consent',version:'1',chainId:8453,verifyingContract:intent.transaction.to};
 const value={owner:intent.owner,account:intent.account,relayer:intent.relayer,callHash:'0x'+intent.transaction.callDigest,
  quoteDigest:'0x'+quote.digest,contractSetDigest:'0x'+intent.contractSetDigest,initCodeHash:intent.initCodeHash,
  paymentAsset:id(asset),maximumPaymentUnits:quote.maximumPaymentUnits,maximumNetworkWei:quote.maximumNetworkWei,validUntil:String(validUntil)};
 return {domain,types:structuredClone(consentTypes),value,digest:TypedDataEncoder.hash(domain,consentTypes,value)};
}

/** The caller must supply an authenticated fee estimate and rate for this exact native relayer call. */
export async function quoteBaseWalletEnrollmentGas({enrollment,relayer,fee,rate,now}){
 const intent=await inspectEnrollment(enrollment,relayer,now);
 if(fee.callDigest!==intent.transaction.callDigest||chainAddress(fee.relayer)!==intent.relayer)
  throw Error('Fee estimate does not cover the exact wallet factory call and relayer');
 const quote=quoteGas({transactionId:intent.transactionId,ownerRef:intent.owner,chainId:'8453',action:'OTHER',
  actionDigest:intent.actionDigest,paymentAsset:asset,paymentKind:'STABLECOIN',paymentMethod:'PREPAID',rate,
  estimatedAt:fee.estimatedAt,expiresAt:fee.expiresAt,operations:[{operationId,callDigest:fee.callDigest,
   executionGasLimit:fee.executionGasLimit,maxFeePerGasWei:fee.maxFeePerGasWei,l1DataFeeCapWei:fee.l1DataFeeCapWei,
   otherNetworkFeeCapWei:fee.otherNetworkFeeCapWei}]},now);
 return {status:'UNSIGNED_BASE_WALLET_ENROLLMENT_GAS_CONSENT',intent,quote,consent:prepareConsent(intent,quote,now),
  ledgerReserved:false,submitted:false,financialExecutionEnabled:false};
}

/** Recheck the account and verify the payer's consent before a separately authorized reservation. */
export async function verifyBaseWalletEnrollmentGasConsent({enrollment,relayer,quote,signature,now}){
 validateGasQuote(quote,now);
 if(typeof signature!=='string'||!/^0x[0-9a-fA-F]{130}(?![\s\S])/.test(signature))
  throw Error('Malformed wallet enrollment payer signature');
 const canonical=Signature.from(signature).serialized;
 const intent=await inspectEnrollment(enrollment,relayer,now);
 const consent=prepareConsent(intent,quote,now);
 if(verifyTypedData(consent.domain,consent.types,consent.value,canonical).toLowerCase()!==intent.owner)
  throw Error('Wallet enrollment gas consent must come from the owner');
 return {status:'BASE_WALLET_ENROLLMENT_PAYER_CONSENT_VERIFIED',intent,quote,consentVerifiedAt:now,
  authorization:{ownerRef:intent.owner,quoteDigest:quote.digest,actionDigest:intent.actionDigest,maximumPaymentUnits:quote.maximumPaymentUnits,
   authorizationDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-CONSENT/v1',consent.digest,canonical])},
  ledgerReserved:false,submitted:false,financialExecutionEnabled:false};
}
