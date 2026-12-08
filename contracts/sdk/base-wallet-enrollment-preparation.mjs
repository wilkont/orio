import {createHash} from 'node:crypto';
import {Transaction} from 'ethers';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {observeBaseFeeOracle} from '../../services/control-foundation/src/base-network-fees.ts';
import {gasDigest,gasUnits,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';
import {verifyBaseWalletEnrollmentGasConsent} from './base-wallet-enrollment-gas.mjs';

const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}(?![\s\S])/.test(value)&&value!=='0'.repeat(64);
function seconds(time){
 const ms=Date.parse(time);
 if(!Number.isFinite(ms)||new Date(ms).toISOString()!==time)throw Error('Invalid wallet deployment signing clock');
 return Math.floor(ms/1000);
}

/** Read current company funding and the exact committed hold before preparing unsigned native bytes. */
export async function prepareBaseWalletEnrollmentSigningDraft(input){
 const clock=input.clock??(()=>new Date().toISOString()),now=clock();
 const {intent,quote,authorization}=await verifyBaseWalletEnrollmentGasConsent({...input,now});
 const peers=[input.first,input.second],providerIds=[input.enrollment.first.sourceId,input.enrollment.second.sourceId];
 if(peers.some(({state,balance,fees,nonce,simulation},index)=>
  [state,balance,fees,nonce,simulation].some(reader=>reader.sourceId!==providerIds[index])))
  throw Error('Signing draft providers do not match the wallet enrollment sources');
 const operation=quote.operations[0],gas=gasUnits(operation.executionGasLimit,true);
 const nonce=gasUnits(input.relayerNonce),priority=gasUnits(input.maxPriorityFeePerGasWei),maximum=gasUnits(operation.maxFeePerGasWei);
 if(nonce>BigInt(Number.MAX_SAFE_INTEGER)||priority>maximum||gas<21_000n||gas>30_000_000n)
  throw Error('Invalid bounded native wallet deployment envelope');
 const tx=Transaction.from({type:2,chainId:8453,nonce:Number(nonce),to:intent.transaction.to,value:0,data:intent.transaction.data,
  accessList:[],gasLimit:gas,maxFeePerGas:maximum,maxPriorityFeePerGas:priority});
 const estimate=await observeBaseFeeOracle(input.first.fees,input.second.fees,String((tx.unsignedSerialized.length-2)/2+80),
  operation.executionGasLimit,()=>seconds(clock()));
 if(BigInt(estimate.baseFeeWei)+priority>maximum||BigInt(estimate.l1FeeWei)>gasUnits(operation.l1DataFeeCapWei)||
  BigInt(estimate.operatorFeeWei)>gasUnits(operation.otherNetworkFeeCapWei))
  throw Error('Observed wallet deployment fees exceed the accepted quote');
 const pin={blockHash:estimate.blockHash,requireCanonical:true};
 const simulationCall={from:intent.relayer,to:intent.transaction.to,data:intent.transaction.data,gas:'0x'+gas.toString(16),value:'0x0'};
 const snapshots=await Promise.all(peers.map(async ({state,balance,nonce:nonceReader,simulation})=>{
  const [factoryCode,accountCode,relayerCode,ownerCode,funding,pinnedNonce,pendingNonce,response]=await Promise.all([
   state.request('eth_getCode',[intent.transaction.to,pin]),state.request('eth_getCode',[intent.account,pin]),
   state.request('eth_getCode',[intent.relayer,pin]),state.request('eth_getCode',[intent.owner,pin]),
   balance.request('eth_getBalance',[intent.relayer,pin]).then(chainQuantity),
   nonceReader.request('eth_getTransactionCount',[intent.relayer,pin]).then(chainQuantity),
   nonceReader.request('eth_getTransactionCount',[intent.relayer,'pending']).then(chainQuantity),
   simulation.simulate(simulationCall,estimate.blockHash),
  ]);
  if(typeof factoryCode!=='string'||factoryCode.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(factoryCode)||
   createHash('sha256').update(Buffer.from(factoryCode.slice(2),'hex')).digest('hex')!==intent.factoryRuntimeSha256||
   [accountCode,relayerCode,ownerCode].some(code=>code!=='0x')||response!=='0x'+intent.account.slice(2).padStart(64,'0'))
   throw Error('Wallet deployment state or exact simulation changed');
  if(funding<gasUnits(quote.maximumNetworkWei)||pinnedNonce!==nonce||pendingNonce!==nonce)
   throw Error('Company relayer funding or nonce cannot cover the accepted enrollment quote');
  const recent=chainObject(await state.request('eth_getBlockByNumber',['0x'+BigInt(estimate.blockNumber).toString(16),false]));
  if(chainHash(recent.hash)!==estimate.blockHash||chainQuantity(recent.number)!==BigInt(estimate.blockNumber))
   throw Error('Wallet deployment pricing checkpoint changed');
  return String(funding);
 }));
 if(snapshots[0]!==snapshots[1])throw Error('Company wallet deployment balance observations disagree');
 const held=await input.loadHeldReservation(intent.transactionId),receipt=held?.reserveReceipt;
 if(!held||gasDigest(held.quote)!==gasDigest(quote)||held.authorizationDigest!==authorization.authorizationDigest||
  typeof receipt?.sequence!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(receipt.sequence)||
  !digest(receipt.requestHash)||!digest(receipt.eventHash))throw Error('Exact committed wallet enrollment gas hold is missing');
 const nonces=await Promise.all(peers.map(peer=>peer.nonce.request('eth_getTransactionCount',[intent.relayer,'pending']).then(chainQuantity)));
 const finished=clock();
 validateGasQuote(quote,finished);
 if(Date.parse(finished)<Date.parse(now)||seconds(finished)-Number(estimate.blockTimestamp)>60||
  BigInt(seconds(finished))>=BigInt(intent.validUntil)||nonces.some(value=>value!==nonce))
  throw Error('Wallet deployment nonce, fees or authorization changed during draft preparation');
 const body={intent,quoteDigest:quote.digest,authorizationDigest:authorization.authorizationDigest,reserveReceipt:receipt,
  checkpoint:{blockNumber:estimate.blockNumber,blockHash:estimate.blockHash,timestamp:estimate.blockTimestamp},
  relayerNonce:String(nonce),unsignedType2:tx.unsignedSerialized,signingDigest:tx.unsignedHash,maximumNetworkWei:quote.maximumNetworkWei};
 return {status:'UNSIGNED_BASE_WALLET_ENROLLMENT_RELAY_DRAFT',...body,
  preparationDigest:gasDigest(['ORIO-BASE-WALLET-ENROLLMENT-DRAFT/v1',body]),nonceLocked:false,persistedForSigning:false,
  signed:false,submitted:false,financialExecutionEnabled:false};
}
