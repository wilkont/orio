import {keccak256,sha256} from 'ethers';
import {chainHash,chainObject,chainQuantity} from '../../services/control-foundation/src/chain-evidence.ts';
import {HttpsBaseWalletSimulationReader} from '../../services/control-foundation/src/chain-rpc.ts';
import {prepareReservedBaseWalletPermit} from './base-wallet-quote.mjs';
import {gasDigest} from '../../services/control-foundation/src/gas-policy.ts';

const hex=n=>'0x'+n.toString(16);
const checkpoint=value=>{
 const row=chainObject(value);
 return {height:chainQuantity(row.number),hash:chainHash(row.hash),time:chainQuantity(row.timestamp)};
};
const same=(a,b)=>a.height===b.height&&a.hash===b.hash&&a.time===b.time;

/** Conservative read-only call simulation. Only trusted callers configure the
 * two transports and pin the authenticated deployed account runtime hash. */
export async function simulateReservedBaseWalletCalls(input,makeReader=(config,action)=>new HttpsBaseWalletSimulationReader(config,action)){
 const {quoteInput,reservation,userOperation,revision,first,second,expectedWalletRuntimeHash}=input;
 const clock=input.clock??Date.now,start=clock();
 if(!Number.isSafeInteger(start)||start<0||typeof expectedWalletRuntimeHash!=='string'||
    !/^0x[0-9a-f]{64}(?![\s\S])/.test(expectedWalletRuntimeHash)||
    expectedWalletRuntimeHash==='0x'+'0'.repeat(64)||first.sourceId===second.sourceId||
    new URL(first.endpoint).hostname===new URL(second.endpoint).hostname)
  throw Error('Invalid independent Base wallet simulation scope');
 const {digest:quoteDigest,expiresAt}=reservation.quote;
 const {value:{operationDigest}}=prepareReservedBaseWalletPermit({...quoteInput,now:new Date(start).toISOString()},reservation,userOperation,revision);
 const finalizedHeight=BigInt(quoteInput.verified.runtime.blockNumber),finalizedTime=BigInt(quoteInput.verified.runtime.blockTimestamp);
 const gas='0x'+userOperation.accountGasLimits.slice(34);
 const exact={sender:userOperation.sender.toLowerCase(),callData:userOperation.callData,gasLimit:String(BigInt(gas))};
 const readers=[makeReader(first,exact),makeReader(second,exact)];
 const heads=await Promise.all(readers.map(async reader=>{
  if(await reader.chain()!=='0x2105')throw Error('Base wallet simulation chain mismatch');
  return checkpoint(await reader.block('latest'));
 }));
 const height=heads[0].height<heads[1].height?heads[0].height:heads[1].height;
 const read=async(reader,i)=>{
  const b=checkpoint(await reader.block(hex(height)));
  if(b.height!==height||heads[i].height===height&&!same(heads[i],b))
   throw Error('Base wallet simulation head changed');
  const code=await reader.walletCode(b.hash);
  if(typeof code!=='string'||code.length>49154||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(code)||
     keccak256(code)!==expectedWalletRuntimeHash)throw Error('Wallet runtime differs from authenticated account');
  if(await reader.simulate(b.hash)!=='0x')throw Error('Base wallet exact calls did not return successfully');
  if(!same(b,checkpoint(await reader.block(hex(height)))))throw Error('Base wallet simulation head changed');
  return b;
 };
 const [a,b]=await Promise.all(readers.map(read)),finish=clock();
 const finishedSeconds=BigInt(Math.floor(finish/1000));
 if(!same(a,b)||!Number.isSafeInteger(finish)||finish<start||finish>=Date.parse(expiresAt)||
   a.time>finishedSeconds||finishedSeconds-a.time>15n||height===0n||
   a.height<finalizedHeight||a.time<finalizedTime)
  throw Error('Base wallet simulation is stale, disagrees or outlasts the quote');
 const body={chainId:'8453',blockNumber:String(a.height),blockHash:a.hash,blockTimestamp:String(a.time),
  quoteDigest,operationDigest,sender:exact.sender,
  callDigest:sha256(exact.callData).slice(2),walletRuntimeHash:expectedWalletRuntimeHash,callGasLimit:exact.gasLimit};
 return {...body,digest:gasDigest(body),status:'BASE_WALLET_CALLS_SIMULATED_ONLY',
  entryPointValidationVerified:false,bundlerAdmissionVerified:false,submitted:false};
}
