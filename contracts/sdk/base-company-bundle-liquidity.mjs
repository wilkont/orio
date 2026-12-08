import {Transaction} from 'ethers';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {observeBaseFeeOracle} from '../../services/control-foundation/src/base-network-fees.ts';
import {HttpsBaseDeploymentBalanceReader,HttpsBaseFeeReader,HttpsBaseTreasuryReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {gasDigest,gasUnits,validateGasQuote} from '../../services/control-foundation/src/gas-policy.ts';
import {prepareUnsignedCompanyBaseBundle} from './base-company-bundle-submission.mjs';

const toSeconds=milliseconds=>Math.floor(milliseconds/1000);
const readersFor=(configuration,relayer)=>({
 fees:new HttpsBaseFeeReader(configuration),balance:new HttpsBaseDeploymentBalanceReader(configuration,relayer),
 state:new HttpsBaseTreasuryReader(configuration,{sender:relayer}),
});

/** Read-only handoff for a trusted stager. The account, quote, and signed
 * operation come from the approved company runtime and its reservation store. */
export async function observeCompanyBaseBundleLiquidity(input,first,second,options={}){
 const context=structuredClone(input),clock=options.clock??Date.now,started=clock();
 const draft=prepareUnsignedCompanyBaseBundle(context,()=>started);
 const {quote}=context.reservation;
 const {relayer,relayerNonce}=draft;
 const peers=[first,second].map(configuration=>(options.makeReaders??readersFor)(configuration,relayer));
 if(peers.some((peer,index)=>[peer.fees,peer.balance,peer.state].some(reader=>reader.sourceId!==[first,second][index].sourceId)))
  throw Error('Relayer evidence providers differ from the trusted configuration');
 const tx=Transaction.from(draft.unsignedType2),component=quote.operations[0];
 const fee=await observeBaseFeeOracle(peers[0].fees,peers[1].fees,String((tx.unsignedSerialized.length-2)/2),
  tx.gasLimit.toString(),()=>toSeconds(clock()));
 const l1Cap=gasUnits(component.l1DataFeeCapWei),operatorCap=gasUnits(component.otherNetworkFeeCapWei);
 if(gasUnits(fee.baseFeeWei)+tx.maxPriorityFeePerGas>tx.maxFeePerGas||
  gasUnits(fee.l1FeeWei)>l1Cap||gasUnits(fee.operatorFeeWei)>operatorCap)
  throw Error('Current Base network fees exceed the authorized relayer envelope');
 const required=tx.gasLimit*tx.maxFeePerGas+l1Cap+operatorCap;
 if(required>gasUnits(quote.maximumNetworkWei))throw Error('Company relayer funding requirement exceeds the committed quote');
 const checkedNonce=gasUnits(relayerNonce);
 const anchor={blockHash:fee.blockHash,requireCanonical:true},height='0x'+BigInt(fee.blockNumber).toString(16);
 const observed=await Promise.all(peers.map(async({state,balance})=>{
  const [code,available,nonceAtBlock,pending]=await Promise.all([
   state.request('eth_getCode',[relayer,anchor]),
   balance.request('eth_getBalance',[relayer,anchor]).then(chainQuantity),
   state.request('eth_getTransactionCount',[relayer,anchor]).then(chainQuantity),
   state.request('eth_getTransactionCount',[relayer,'pending']).then(chainQuantity),
  ]);
  if(code!=='0x')throw Error('Company relayer requires a non-delegated EOA');
  if(available<required||checkedNonce!==nonceAtBlock||checkedNonce!==pending)
   throw Error('Company relayer funding or nonce is unavailable');
  const [after,lastPending]=await Promise.all([
   state.request('eth_getBlockByNumber',[height,false]).then(chainObject),
   state.request('eth_getTransactionCount',[relayer,'pending']).then(chainQuantity),
  ]);
  if(chainQuantity(after.number)!==BigInt(fee.blockNumber)||chainHash(after.hash)!==fee.blockHash||
   chainQuantity(after.timestamp)!==BigInt(fee.blockTimestamp)||chainQuantity(after.baseFeePerGas)!==BigInt(fee.baseFeeWei)||
   lastPending!==checkedNonce)throw Error('Company relayer nonce or fee checkpoint changed during verification');
  return available;
 }));
 if(observed[0]!==observed[1])throw Error('Base providers disagree on the company relayer balance');
 const finished=clock(),asOf=toSeconds(finished);
 validateGasQuote(quote,new Date(finished).toISOString());
 const expiresAt=Math.min(Date.parse(quote.expiresAt),Number(draft.validUntil)*1000,(Number(fee.blockTimestamp)+15)*1000);
 if(finished<started||finished>=expiresAt||asOf<Number(fee.blockTimestamp)||BigInt(asOf)<=gasUnits(draft.validAfter))
  throw Error('Company relayer liquidity observation expired');
 const facts={transactionId:draft.transactionId,quoteDigest:quote.digest,preparationDigest:draft.preparationDigest,
  signingDigest:draft.signingDigest,relayer,relayerNonce,requiredNativeWei:String(required),observedNativeWei:String(observed[0]),
  fee,observedAt:finished,expiresAt};
 return {draft,liquidity:{...facts,status:'COMPANY_BUNDLE_RELAYER_LIQUIDITY_OBSERVED',
  evidenceDigest:gasDigest(['ORIO-COMPANY-BUNDLE-LIQUIDITY/v1',facts]),onChainNonceLocked:false,
  signingAuthorized:false,broadcastAuthorized:false,submitted:false}};
}
