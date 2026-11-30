import { AbiCoder,Interface,getAddress,keccak256 } from 'ethers';

const coder=AbiCoder.defaultAbiCoder();
const pyth=new Interface(['function getUpdateFee(bytes[]) view returns (uint256)','function updatePriceFeeds(bytes[]) payable']);
const streams=new Interface(['function submit(bytes)']);
const tuple=['bytes32','uint32','uint32','uint192','uint192','uint32','int192','int192','int192'];
const bytes=(value,max)=>{
 if(typeof value!=='string'||!/^0x(?:[a-fA-F0-9]{2})+(?![\s\S])/.test(value)||value.length>2+2*max)throw Error('Invalid bounded feed payload');
 return value.toLowerCase();
};
const addr=value=>{
 const address=getAddress(value).toLowerCase();
 if(address==='0x'+'0'.repeat(40))throw Error('Invalid feed update address');
 return address;
};
const integer=value=>{
 if(typeof value!=='string'||!/^(0|[1-9][0-9]{0,77})(?![\s\S])/.test(value))throw Error('Invalid feed update integer');
 return BigInt(value);
};
const id=value=>{const result=bytes(value,32);if(result.length!==66||BigInt(result)===0n)throw Error('Invalid feed identity');return result;};
const clock=value=>{if(!Number.isSafeInteger(value)||value<1)throw Error('Invalid feed update clock');return BigInt(value);};
const nowWithin=(observed,previous,now)=>observed>previous&&observed<=now&&now-observed<=300n;

/** Vendor metadata is only a filter. The configured on-chain adapter must
 * still verify the full signed payload. Output cannot sign, spend or broadcast. */
export function prepareBaseStreamsUpdate(config,envelope,nowSeconds){
 const now=clock(nowSeconds),feedId=id(config.feedId),payload=bytes(envelope,16384),target=addr(config.adapter);
 if(config.chainId!=='8453'||config.billing!=='SUBSCRIPTION_ZERO_ONCHAIN_VALUE'||!/^0x(?:0003|1003)/.test(feedId))
  throw Error('Unapproved Base Streams relay configuration');
 let report;
 try{
  const [,reportData]=coder.decode(['bytes32[3]','bytes'],payload);
  if(reportData.length!==2+9*64)throw Error('Malformed report body');
  report=coder.decode(tuple,reportData);
 }catch{throw Error('Invalid Streams v3 payload');}
 const [actual,validFrom,observed,,,expiry,price,bid,ask]=report;
 if(actual!==feedId||validFrom<=0n||validFrom>observed||!nowWithin(observed,integer(config.lastObservedAt),now)||
  expiry<=now||bid<=0n||price<bid||price>ask)
  throw Error('Streams update is not fresh, valid or for the admitted feed');
 return {status:'UNSIGNED_RESERVE_FEED_UPDATE',provider:'CHAINLINK_STREAMS',chainId:'8453',target,feedId,
  value:'0',data:streams.encodeFunctionData('submit',[payload]),payloadDigest:keccak256(payload),
  observedAt:String(observed),expiresAt:String(expiry),signatureVerified:false,submitted:false};
}

/** A private observer supplies a two-provider, block-hash-pinned quote for
 * this exact calldata. A fee quote is not a verifier or payment authorization. */
export async function prepareBasePythCoreUpdate(config,response,quoteUpdateFee,nowSeconds){
 const now=clock(nowSeconds),feedId=id(config.feedId),target=addr(config.contract),maxFee=integer(config.maximumUpdateFeeWei);
 if(config.chainId!=='8453'||!Number.isSafeInteger(config.precision)||config.precision<0||config.precision>18||
  !Number.isSafeInteger(config.confidenceLimitPpm)||config.confidenceLimitPpm<1||config.confidenceLimitPpm>1_000_000||
  !Array.isArray(response?.parsed)||response.parsed.length!==1||!Array.isArray(response.binary?.data)||
  response.binary.encoding!=='hex'||response.binary.data.length!==1)throw Error('Invalid single-feed Pyth Core update');
 const parsed=response.parsed[0],price=integer(parsed?.price?.price),confidence=integer(parsed?.price?.conf);
 const observed=clock(parsed?.price?.publish_time);
 if(typeof parsed.id!=='string'||id('0x'+parsed.id.replace(/^0x/,''))!==feedId||price===0n||price>=1n<<63n||
  confidence>=1n<<64n||parsed.price.expo!==-config.precision||confidence*1_000_000n>price*BigInt(config.confidenceLimitPpm)||
  !nowWithin(observed,integer(config.lastObservedAt),now))throw Error('Pyth price is not fresh, confident or for the admitted feed');
 const raw=response.binary.data[0];
 if(typeof raw!=='string')throw Error('Invalid Pyth binary encoding');
 const update=bytes('0x'+raw.replace(/^0x/,''),16384),updates=[update],feeCall=pyth.encodeFunctionData('getUpdateFee',[updates]);
 const quote=await quoteUpdateFee(Object.freeze({chainId:'8453',target,data:feeCall}));
 const amount=integer(quote?.feeWei),asOf=integer(quote?.blockTimestamp);
 if(quote.chainId!=='8453'||addr(quote.target)!==target||quote.callDigest!==keccak256(feeCall)||id(quote.blockHash)!==quote.blockHash||
  !Array.isArray(quote.sources)||quote.sources.length!==2||quote.sources.some(v=>typeof v!=='string'||!v.trim())||
  new Set(quote.sources).size!==2||asOf>now||now-asOf>60n||amount>maxFee)throw Error('No valid bounded two-provider Pyth fee quote');
 return {status:'UNSIGNED_RESERVE_FEED_UPDATE',provider:'PYTH_CORE',chainId:'8453',target,feedId,
  value:amount.toString(),data:pyth.encodeFunctionData('updatePriceFeeds',[updates]),payloadDigest:keccak256(update),
  feeQuoteBlockHash:quote.blockHash,observedAt:String(observed),expiresAt:String(observed+300n),signatureVerified:false,submitted:false};
}

/** Both readers must be admitted HttpsPythUpdateFeeReader instances in the
 * hosted configuration. An unfinalized fee observation is not a reserve mark. */
export function createBasePythFeeObserver(config,first,second,readClock=()=>Math.floor(Date.now()/1000)){
 const target=addr(config.contract),readers=[first,second],sourceIds=readers.map(r=>r.sourceId);
 if(config.chainId!=='8453'||first===second||sourceIds.some(v=>typeof v!=='string'||!v.trim())||new Set(sourceIds).size!==2)
  throw Error('Distinct admitted Base Pyth fee providers required');
 const canonical=value=>{
  if(typeof value!=='string'||!/^0x(0|[1-9a-f][0-9a-f]*)(?![\s\S])/.test(value))throw Error('Malformed Pyth fee block');
  return BigInt(value);
 };
 const block=value=>({number:canonical(value?.number),timestamp:canonical(value?.timestamp),hash:id(value?.hash)});
 return async input=>{
  if(input.chainId!=='8453'||input.target!==target)throw Error('Pyth fee call outside the fixed target');
  const data=bytes(input.data,17000);
  const [updates]=pyth.decodeFunctionData('getUpdateFee',data);
  if(updates.length!==1||pyth.encodeFunctionData('getUpdateFee',[updates])!==data)throw Error('Pyth fee query must match one canonical payload');
  const heads=await Promise.all(readers.map(async r=>{
   if(await r.request('eth_chainId',[])!=='0x2105')throw Error('Pyth fee source chain mismatch');
   return block(await r.request('eth_getBlockByNumber',['latest',false]));
  }));
  const height=heads[0].number<heads[1].number?heads[0].number:heads[1].number;
  const [a,b]=await Promise.all(readers.map(async (r,i)=>{
   const anchor=async()=>{
    const current=block(await r.request('eth_getBlockByNumber',['0x'+height.toString(16),false]));
    const head=heads[i];
    if(current.number!==height||head.number===height&&(current.hash!==head.hash||current.timestamp!==head.timestamp))
     throw Error('Pyth fee anchor changed');
    return current;
   };
   const snap=await anchor(),fee=await r.request('eth_call',[{to:target,data},{blockHash:snap.hash,requireCanonical:true}]);
   if(typeof fee!=='string'||!/^0x[0-9a-f]{64}(?![\s\S])/.test(fee))throw Error('Malformed Pyth update fee');
   const again=await anchor();
   if(snap.hash!==again.hash||snap.timestamp!==again.timestamp)throw Error('Pyth fee anchor changed');
   return {blockHash:snap.hash,blockTimestamp:String(snap.timestamp),feeWei:BigInt(fee).toString()};
  }));
  const now=clock(readClock()),asOf=integer(a.blockTimestamp);
  if(a.blockHash!==b.blockHash||a.blockTimestamp!==b.blockTimestamp||a.feeWei!==b.feeWei||
   height===0n||asOf>now||now-asOf>60n)throw Error('Pyth fee observations disagree or are stale');
  return {...a,chainId:'8453',target,callDigest:keccak256(data),sources:[...sourceIds]};
 };
}
