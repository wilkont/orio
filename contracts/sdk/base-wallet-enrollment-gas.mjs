import {getCreate2Address,id,Interface,sha256,Signature,TypedDataEncoder,verifyTypedData} from 'ethers';
import {chainAddress,chainHash} from '../../services/control-foundation/src/chain-evidence.ts';
import {gasDigest,quoteGas,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';
import {prepareBaseWalletEnrollment} from './base-wallet-enrollment.mjs';

const asset='erc20:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const operationId='create-base-wallet';
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(x);
const withIdentity=intent=>({...intent,transactionId:`base-wallet-enrollment:${intent.account}`,
 actionDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT/v1',intent])});
const factoryAbi=new Interface([
 'function WALLET_ENROLLMENT_RELAY_VERSION() view returns (uint256)',
 'function createAccountFor(address,address[],uint256,uint48,bytes32,uint48,address) returns (address)',
]);
const consentTypes={WalletEnrollmentGasConsent:[
 {name:'owner',type:'address'},{name:'account',type:'address'},{name:'relayer',type:'address'},
 {name:'callHash',type:'bytes32'},{name:'quoteDigest',type:'bytes32'},{name:'contractSetDigest',type:'bytes32'},
 {name:'initCodeHash',type:'bytes32'},{name:'paymentAsset',type:'bytes32'},
 {name:'maximumPaymentUnits',type:'uint256'},{name:'maximumNetworkWei',type:'uint256'},{name:'validUntil',type:'uint48'},
]};

/** Obtain guarded calldata before asking the admitted native fee estimator for a quote. */
export async function prepareBaseWalletEnrollmentRelay({enrollment,relayer,expiresAt,now}){
 const observedAt=Date.parse(now);
 if(!Number.isSafeInteger(observedAt)||new Date(observedAt).toISOString()!==now)throw Error('Invalid wallet enrollment quote clock');
 const validUntil=Math.floor(Date.parse(expiresAt)/1000);
 if(!Number.isSafeInteger(validUntil)||validUntil<=Math.floor(observedAt/1000)||BigInt(validUntil)>=1n<<48n)
  throw Error('Wallet deployment gas consent is expired or outside authorized bounds');
 const {owner,account,guardians,threshold,delaySeconds,salt,contractSetDigest,factoryRuntimeSha256,initCodeHash,transaction,checkpoint}=await prepareBaseWalletEnrollment({
  ...enrollment,nowSeconds:Math.floor(observedAt/1000),
 });
 const sender=chainAddress(relayer);
 if(BigInt(sender)===0n||[transaction.to,owner,account,...guardians].includes(sender))
  throw Error('Wallet enrollment requires a distinct company relayer');
 const pin={blockHash:checkpoint.blockHash,requireCanonical:true};
 const guard='WALLET_ENROLLMENT_RELAY_VERSION';
 const versionCall={to:transaction.to,data:factoryAbi.encodeFunctionData(guard)};
 await Promise.all([enrollment.first,enrollment.second].map(async reader=>{
  if(await reader.request('eth_getCode',[owner,pin])!=='0x')
   throw Error('This enrollment gas consent requires an externally owned wallet payer');
  if(await reader.request('eth_call',[versionCall,pin])!==factoryAbi.encodeFunctionResult(guard,[1]))
   throw Error('The Base factory has no matching guarded enrollment relay');
 }));
 const data=factoryAbi.encodeFunctionData('createAccountFor',[owner,guardians,threshold,delaySeconds,salt,validUntil,sender]);
 const guardedTransaction={to:transaction.to,value:'0',data,callDigest:sha256(data).slice(2)};
 return withIdentity({chainId:'8453',owner,account,relayer:sender,contractSetDigest,factoryRuntimeSha256,initCodeHash,salt,
  validUntil:String(validUntil),transaction:guardedTransaction});
}

function prepareConsent(intent,quote,now){
 const operation=quote.operations[0];
 if(quote.chainId!=='8453'||quote.ownerRef!==intent.owner||quote.transactionId!==intent.transactionId||
  quote.action!=='OTHER'||quote.actionDigest!==intent.actionDigest||quote.paymentMethod!=='PREPAID'||
  quote.paymentKind!=='STABLECOIN'||quote.paymentAsset!==asset||quote.operations.length!==1||
  operation.operationId!==operationId||operation.callDigest!==intent.transaction.callDigest)
  throw Error('Gas quote does not cover the exact wallet deployment');
 if(String(Math.floor(Date.parse(quote.expiresAt)/1000))!==intent.validUntil||
    BigInt(intent.validUntil)<=BigInt(Math.floor(Date.parse(now)/1000))||
    BigInt(quote.maximumPaymentUnits)>=1n<<256n||BigInt(quote.maximumNetworkWei)>=1n<<256n)
  throw Error('Wallet deployment gas consent is expired or outside authorized bounds');
 const domain={name:'ORIO Wallet Enrollment Gas Consent',version:'1',chainId:8453,verifyingContract:intent.transaction.to};
 const value={owner:intent.owner,account:intent.account,relayer:intent.relayer,callHash:'0x'+intent.transaction.callDigest,
  quoteDigest:'0x'+quote.digest,contractSetDigest:'0x'+intent.contractSetDigest,initCodeHash:intent.initCodeHash,
  paymentAsset:id(asset),maximumPaymentUnits:quote.maximumPaymentUnits,maximumNetworkWei:quote.maximumNetworkWei,validUntil:intent.validUntil};
 return {domain,types:structuredClone(consentTypes),value,digest:TypedDataEncoder.hash(domain,consentTypes,value)};
}

/** The caller must supply an authenticated fee estimate and rate for this exact native relayer call. */
export async function quoteBaseWalletEnrollmentGas({enrollment,relayer,fee,rate,now}){
 const intent=await prepareBaseWalletEnrollmentRelay({enrollment,relayer,expiresAt:fee.expiresAt,now});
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
 const intent=await prepareBaseWalletEnrollmentRelay({enrollment,relayer,expiresAt:quote.expiresAt,now});
 const authorization=verifySignature(intent,quote,signature,now);
 return {status:'BASE_WALLET_ENROLLMENT_PAYER_CONSENT_VERIFIED',intent,quote,consentVerifiedAt:now,authorization,
  ledgerReserved:false,submitted:false,financialExecutionEnabled:false};
}

function verifySignature(intent,quote,signature,now){
 if(typeof signature!=='string'||!/^0x[0-9a-fA-F]{130}(?![\s\S])/.test(signature))
  throw Error('Malformed wallet enrollment payer signature');
 const canonical=Signature.from(signature).serialized;
 const consent=prepareConsent(intent,quote,now);
 if(verifyTypedData(consent.domain,consent.types,consent.value,canonical).toLowerCase()!==intent.owner)
  throw Error('Wallet enrollment gas consent must come from the owner');
 return {ownerRef:intent.owner,quoteDigest:quote.digest,actionDigest:intent.actionDigest,maximumPaymentUnits:quote.maximumPaymentUnits,
  authorizationDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-CONSENT/v1',consent.digest,canonical])};
}

/** Check a retained historical consent without assuming the wallet is still undeployed. */
export function verifyArchivedBaseWalletEnrollmentConsent({intent,quote,signature,now}){
 validateGasQuote(quote,now);
 const {to,value,data}=intent.transaction;
 if(value!=='0'||typeof data!=='string'||data.length>8194||chainAddress(to)!==to||
   !digest(intent.contractSetDigest)||!digest(intent.factoryRuntimeSha256))throw Error('Invalid archived wallet deployment intent');
 const method='createAccountFor';
 const args=factoryAbi.decodeFunctionData(method,data);
 const [owner,, , ,salt,validUntil,relayer]=args;
 const initCodeHash=chainHash(intent.initCodeHash);
 if(factoryAbi.encodeFunctionData(method,args)!==data)throw Error('Noncanonical archived factory calldata');
 const exact=withIdentity({chainId:'8453',owner:owner.toLowerCase(),account:getCreate2Address(to,salt,initCodeHash).toLowerCase(),
  relayer:relayer.toLowerCase(),contractSetDigest:intent.contractSetDigest,factoryRuntimeSha256:intent.factoryRuntimeSha256,
  initCodeHash,salt,validUntil:String(validUntil),transaction:{to,value,data,callDigest:sha256(data).slice(2)}});
 if(gasDigest(exact)!==gasDigest(intent))throw Error('Archived wallet deployment intent changed');
 return verifySignature(exact,quote,signature,now);
}
