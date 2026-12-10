import type { ChainReader } from './finalized-transfer.ts';
import type { AutonomousReader } from './finalized-autonomous.ts';
import { userOperationEventTopic } from './finalized-user-operation.ts';
import {setTimeout as delay} from 'node:timers/promises';

type Method = Parameters<ChainReader['request']>[0];
type BundlerMethod = 'eth_chainId' | 'eth_supportedEntryPoints';
type ReserveMethod='eth_chainId'|'eth_getBlockByNumber'|'eth_getCode'|'eth_call';
type AutonomousMethod=Parameters<AutonomousReader['request']>[0];
type TreasuryMethod=ReserveMethod|Method|'eth_getTransactionCount'|'eth_getTransactionByHash';
type CustodyMethod=ReserveMethod|'eth_getStorageAt';
type BalanceMethod='eth_getBalance';
export const baseNativeUsdc='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const circleImplementationSlot='0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3';
export interface ReserveReader {
 readonly sourceId:string;
 request(method:ReserveMethod,params:unknown[]):Promise<unknown>;
}
export interface BundlerReader {
  readonly sourceId: string;
  request(method: BundlerMethod, params: unknown[]): Promise<unknown>;
}

export interface ChainRpcConfiguration {
  sourceId: string;
  endpoint: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export class QualificationRpcUnavailable extends Error {
  constructor(){super('Qualification RPC temporarily unavailable');}
}

class TemporaryRpcResponse extends Error {
  readonly waitMs:number;
  constructor(waitMs=0){super('Temporary RPC response');this.waitMs=waitMs;}
}

function retryDelay(header:string|null):number {
  if(header===null)return 0;
  const value=/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now();
  return Number.isNaN(value)?0:Math.max(0,value);
}

/** Trusted deployment configuration only. No customer-controlled URLs or headers. */
class ReadOnlyHttpsRpc {
  readonly sourceId: string;
  private readonly endpoint: string;
  private readonly headers: Headers;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly qualification:boolean;
  private nextRequestAt=0;

  constructor(configuration: ChainRpcConfiguration, fetchImplementation: typeof fetch = fetch, qualification=false) {
    this.qualification=qualification;
    this.sourceId = configuration.sourceId;
    if (!this.sourceId || this.sourceId.trim() !== this.sourceId || this.sourceId.length > 128)
      throw new Error('Invalid chain source identity');
    let endpoint: URL;
    try { endpoint = new URL(configuration.endpoint); }
    catch { throw new Error('Invalid chain RPC endpoint'); }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash)
      throw new Error('Chain RPC requires HTTPS without URL credentials or fragments');
    this.endpoint = endpoint.href;
    this.timeoutMs = configuration.timeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30000)
      throw new Error('Invalid chain RPC timeout');
    try { this.headers = new Headers(configuration.headers); }
    catch { throw new Error('Invalid chain RPC headers'); }
    this.headers.set('Content-Type', 'application/json');
    this.headers.set('Accept', 'application/json');
    this.fetch = fetchImplementation;
  }

  async request(method: Method | BundlerMethod | ReserveMethod | AutonomousMethod | TreasuryMethod | CustodyMethod | BalanceMethod, params: unknown[], feeObservation=false,
    pythFeeTarget?:string, baseLaunchObservation=false,treasury?:{sender:string;transactionHash?:string},baseCustody=false,
    balanceAddress?:string, simulation?:{from:string;data:string;gas:string;to:string}|{from:string;data:string;gas:string;value:'0x0'},
    scopedSearch?:object): Promise<unknown> {
    if (!Array.isArray(params)) throw new Error('Invalid read-only RPC parameters');
    const chainId = method === 'eth_chainId' && params.length === 0;
    const receipt = method === 'eth_getTransactionReceipt' && params.length === 1 &&
      typeof params[0] === 'string' && /^0x[0-9a-f]{64}$/.test(params[0]);
    const block = method === 'eth_getBlockByNumber' && params.length === 2 && params[1] === false &&
      typeof params[0] === 'string' && (params[0] === 'finalized' || feeObservation&&params[0]==='latest' || /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(params[0]));
    const supported = method === 'eth_supportedEntryPoints' && params.length === 0;
    const pinned=(value:unknown)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
      Object.keys(value).sort().join(',')==='blockHash,requireCanonical'&&
      (value as Record<string,unknown>).requireCanonical===true&&
      typeof (value as Record<string,unknown>).blockHash==='string'&&
      /^0x[0-9a-f]{64}(?![\s\S])/.test((value as Record<string,unknown>).blockHash as string);
    const target=(value:unknown)=>typeof value==='string'&&/^0x[0-9a-f]{40}(?![\s\S])/.test(value);
    const code=method==='eth_getCode'&&params.length===2&&target(params[0])&&pinned(params[1]);
    const nonce=method==='eth_getTransactionCount'&&treasury&&params.length===2&&params[0]===treasury.sender&&
      (pinned(params[1])||params[1]==='pending');
    const balance=method==='eth_getBalance'&&balanceAddress&&params.length===2&&params[0]===balanceAddress&&pinned(params[1]);
    const transaction=method==='eth_getTransactionByHash'&&treasury?.transactionHash&&params.length===1&&params[0]===treasury.transactionHash;
    const simulated=method==='eth_call'&&simulation&&params.length===2&&params[0]===simulation&&pinned(params[1]);
    const implementation=method==='eth_getStorageAt'&&baseCustody&&params.length===3&&params[0]===baseNativeUsdc&&
     params[1]===circleImplementationSlot&&pinned(params[2]);
    const call=method==='eth_call'&&params.length===2&&params[0]!==null&&typeof params[0]==='object'&&!Array.isArray(params[0])&&
      Object.keys(params[0]).sort().join(',')==='data,to'&&target((params[0] as Record<string,unknown>).to)&&
      typeof (params[0] as Record<string,unknown>).data==='string'&&
      (/^0x[0-9a-f]{8}(?:[0-9a-f]{64}){0,4}(?![\s\S])/.test((params[0] as Record<string,unknown>).data as string)||
       (params[0] as Record<string,unknown>).to===pythFeeTarget&&singlePythFee((params[0] as Record<string,unknown>).data as string)||
       baseLaunchObservation&&baseLaunchOperationHash((params[0] as Record<string,unknown>).data as string))&&pinned(params[1]);
    const filter=params[0] as Record<string,unknown>|undefined;
    const logs=method==='eth_getLogs'&&params.length===1&&filter!==null&&typeof filter==='object'&&!Array.isArray(filter)&&
      Object.keys(filter).sort().join(',')==='address,fromBlock,toBlock,topics'&&
      typeof filter.fromBlock==='string'&&/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(filter.fromBlock)&&
      typeof filter.toBlock==='string'&&/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(filter.toBlock)&&
      BigInt(filter.toBlock)>=BigInt(filter.fromBlock)&&BigInt(filter.toBlock)-BigInt(filter.fromBlock)<2000n&&
      Array.isArray(filter.address)&&filter.address.length===3&&filter.address.every(target)&&new Set(filter.address).size===3&&
      Array.isArray(filter.topics)&&filter.topics.length===1&&Array.isArray(filter.topics[0])&&filter.topics[0].length===3&&
      filter.topics[0].every((t:unknown)=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t));
    const scopedLogs=method==='eth_getLogs'&&params.length===1&&scopedSearch&&params[0]===scopedSearch;
    if (!chainId && !receipt && !block && !supported && !code && !call && !logs && !nonce && !transaction && !implementation && !balance&&!simulated&&!scopedLogs)
      throw new Error('Unsupported read-only chain RPC request');
    const body=JSON.stringify({jsonrpc:'2.0',id:1,method,params});
    for(let attempt=0;;attempt++){
      try{
        if(this.qualification){
          const now=performance.now(),start=Math.max(now,this.nextRequestAt);
          this.nextRequestAt=start+250;
          if(start>now)await delay(start-now);
        }
        return await this.exchange(body);
      }catch(error){
        if(this.qualification&&error instanceof TemporaryRpcResponse&&error.waitMs<=2000){
          if(attempt===2)throw new QualificationRpcUnavailable();
          await delay(Math.max(error.waitMs,250*2**attempt));
          continue;
        }
        // Provider errors can contain authenticated URLs, headers and response bodies.
        throw new Error('Chain RPC request failed');
      }
    }
  }

  async estimateBaseUserOperation(operation: BaseBundlerGasOperation): Promise<unknown> {
    // Rebuild the wire object and use an invalid, full-length EOA signature.
    // A production account signature is never sent to an estimation endpoint.
    const { sender, nonce, callData, callGasLimit, verificationGasLimit, preVerificationGas, maxFeePerGas,
      maxPriorityFeePerGas, paymaster, paymasterVerificationGasLimit, paymasterPostOpGasLimit, paymasterData } = operation;
    const operationForEstimate = { sender, nonce, callData, callGasLimit, verificationGasLimit, preVerificationGas,
      maxFeePerGas, maxPriorityFeePerGas, paymaster, paymasterVerificationGasLimit, paymasterPostOpGasLimit,
      paymasterData, signature: '0x' + 'ff'.repeat(65) };
    try {
      return await this.exchange(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_estimateUserOperationGas',
        params: [operationForEstimate, baseWalletEntryPoint] }));
    } catch {
      throw Error('Base bundler gas estimate unavailable');
    }
  }

  async readPimlicoGasPrices(): Promise<unknown> {
    try {
      return await this.exchange(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'pimlico_getUserOperationGasPrice', params: [] }));
    } catch {
      throw Error('Pimlico gas price recommendation unavailable');
    }
  }

  private async exchange(body:string):Promise<unknown>{
      const signal=AbortSignal.timeout(this.timeoutMs);
      let response:Response;
      try{
        response=await this.fetch(this.endpoint,{method:'POST',headers:this.headers,redirect:'error',signal,body});
      }catch(error){
        const code=error instanceof Error&&error.cause&&typeof error.cause==='object'&&Reflect.get(error.cause,'code');
        if(signal.aborted||['ECONNRESET','EPIPE','ETIMEDOUT','EAI_AGAIN','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(String(code)))
          throw new TemporaryRpcResponse();
        throw error;
      }
      if(!response.ok){
        const wait=retryDelay(response.headers.get('Retry-After'));
        await response.body?.cancel();
        if([408,429,500,502,503,504].includes(response.status))throw new TemporaryRpcResponse(wait);
        throw Error('Invalid RPC response');
      }
      if(!response.body)throw Error('Invalid RPC response');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 2 * 1024 * 1024) {
            await reader.cancel();
            throw new Error('RPC response exceeded limit');
          }
          chunks.push(chunk.value);
        }
      } catch(error){
        if(signal.aborted)throw new TemporaryRpcResponse();
        throw error;
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
      if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid RPC response envelope');
      const envelope = value as Record<string, unknown>;
      const rpcError=envelope.error as {code?:unknown;message?:unknown}|undefined;
      if(envelope.jsonrpc==='2.0'&&envelope.id===1&&!Object.hasOwn(envelope,'result')&&
        (rpcError?.code===429||rpcError?.code===-32005&&typeof rpcError.message==='string'&&
          /\brate limit|too many requests|request rate\b/i.test(rpcError.message)))throw new TemporaryRpcResponse();
      if (envelope.jsonrpc !== '2.0' || envelope.id !== 1 ||
          Object.hasOwn(envelope, 'error') || !Object.hasOwn(envelope, 'result'))
        throw new Error('Invalid RPC response envelope');
      return envelope.result;
  }
}

/** Immutable single-address groups and bounded complete-block history only. */
export class HttpsBaseRotationHistoryReader {
  readonly sourceId:string;
  readonly #rpc:ReadOnlyHttpsRpc;
  readonly #groups:ReadonlyArray<Readonly<{address:string;topics:readonly string[]}>>;
  constructor(configuration:ChainRpcConfiguration,groups:ReadonlyArray<{address:string;topics:readonly string[]}>,
    fetchImplementation:typeof fetch=fetch){
    if(groups.length!==4||new Set(groups.map(group=>group.address)).size!==4||
      groups.some(group=>!/^0x[0-9a-f]{40}(?![\s\S])/.test(group.address)||BigInt(group.address)===0n||
        group.topics.length<1||group.topics.length>2||new Set(group.topics).size!==group.topics.length||
        group.topics.some(topic=>!/^0x[0-9a-f]{64}(?![\s\S])/.test(topic))))
      throw Error('Invalid exact rotation log groups');
    this.#groups=groups.map(group=>Object.freeze({address:group.address,topics:Object.freeze([...group.topics])}));
    this.#rpc=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.#rpc.sourceId;
  }
  chain(){return this.#rpc.request('eth_chainId',[]);}
  block(height:string){return this.#rpc.request('eth_getBlockByNumber',[height,false]);}
  logs(from:bigint,to:bigint){
    if(from<=0n||to<from||to-from>=200n)throw Error('Out-of-scope rotation history range');
    return Promise.all(this.#groups.map(group=>{
      const query={fromBlock:'0x'+from.toString(16),toBlock:'0x'+to.toString(16),address:group.address,topics:[group.topics]};
      return this.#rpc.request('eth_getLogs',[query],false,undefined,false,undefined,false,undefined,undefined,query);
    }));
  }
}

/** Bound read-only discovery of one UserOperation hash at Base EntryPoint v0.8. */
export class HttpsBaseWalletOperationHistoryReader implements ChainReader {
  readonly sourceId:string;
  readonly #rpc:ReadOnlyHttpsRpc;
  readonly #hash:string;
  constructor(configuration:ChainRpcConfiguration,userOperationHash:string,fetchImplementation:typeof fetch=fetch){
    if(!/^0x[0-9a-f]{64}(?![\s\S])/.test(userOperationHash)||BigInt(userOperationHash)===0n)
      throw Error('Invalid exact wallet operation hash');
    this.#hash=userOperationHash;
    this.#rpc=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.#rpc.sourceId;
  }
  request(method:Parameters<ChainReader['request']>[0],params:unknown[]){
    if(!['eth_chainId','eth_getBlockByNumber','eth_getTransactionReceipt'].includes(method))
      throw Error('Unsupported wallet operation observation request');
    return this.#rpc.request(method,params);
  }
  logs(from:bigint,to:bigint){
    if(from<=0n||to<from||to-from>=200n)throw Error('Out-of-scope wallet operation history range');
    const query={fromBlock:'0x'+from.toString(16),toBlock:'0x'+to.toString(16),address:'0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
      topics:[userOperationEventTopic,this.#hash]};
    return this.#rpc.request('eth_getLogs',[query],false,undefined,false,undefined,false,undefined,undefined,query);
  }
}

/** Only one authenticated wallet's exact EntryPoint call; no broadcast or overrides. */
export class HttpsBaseWalletSimulationReader {
  readonly sourceId:string;
  readonly #rpc:ReadOnlyHttpsRpc;
  readonly #call:Readonly<{from:string;to:string;data:string;gas:string}>;
  constructor(configuration:ChainRpcConfiguration, action:{sender:string;callData:string;gasLimit:string},fetchImplementation:typeof fetch=fetch){
    const {sender,callData,gasLimit}=action;
    if(typeof sender!=='string'||!/^0x[0-9a-f]{40}(?![\s\S])/.test(sender)||BigInt(sender)===0n||
       typeof callData!=='string'||callData.length>65538||!/^0x34fcd5be(?:[0-9a-f]{2})+(?![\s\S])/.test(callData)||
       typeof gasLimit!=='string'||!/^[1-9][0-9]{0,8}(?![\s\S])/.test(gasLimit)||BigInt(gasLimit)>30_000_000n)
      throw Error('Invalid Base wallet simulation scope');
    this.#rpc=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
    this.sourceId=this.#rpc.sourceId;
    this.#call=Object.freeze({from:'0x4337084d9e255ff0702461cf8895ce9e3b5ff108',to:sender,data:callData,gas:'0x'+BigInt(gasLimit).toString(16)});
  }
  chain(){return this.#rpc.request('eth_chainId',[]);}
  block(height:string){return this.#rpc.request('eth_getBlockByNumber',[height,false],true);}
  walletCode(blockHash:string){return this.#rpc.request('eth_getCode',[this.#call.to,{blockHash,requireCanonical:true}]);}
  simulate(blockHash:string){return this.#rpc.request('eth_call',[this.#call,{blockHash,requireCanonical:true}],false,undefined,false,
    undefined,false,undefined,this.#call);}
}

/** Simulate one exact zero-value direct CREATE; never accept caller RPC parameters. */
export class HttpsBaseRotationCreationReader {
  readonly #rpc:ReadOnlyHttpsRpc;
  readonly #call:Readonly<{from:string;data:string;gas:string;value:'0x0'}>;
  constructor(configuration:ChainRpcConfiguration,action:{sender:string;initCode:string;gasLimit:string},
    fetchImplementation:typeof fetch=fetch){
    const {sender,initCode,gasLimit}=action;
    if(typeof sender!=='string'||!/^0x[0-9a-f]{40}(?![\s\S])/.test(sender)||BigInt(sender)===0n||
       typeof initCode!=='string'||initCode.length>98_306||!/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(initCode)||
       typeof gasLimit!=='string'||!/^[1-9][0-9]{0,7}(?![\s\S])/.test(gasLimit)||BigInt(gasLimit)>16_777_216n)
      throw Error('Invalid exact rotation creation simulation scope');
    this.#rpc=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
    this.#call=Object.freeze({from:sender,data:initCode,gas:'0x'+BigInt(gasLimit).toString(16),value:'0x0'});
  }
  simulate(blockHash:string){
    return this.#rpc.request('eth_call',[this.#call,{blockHash,requireCanonical:true}],false,undefined,false,
      undefined,false,undefined,this.#call);
  }
}

/** Simulate only a single guarded, zero-value wallet creation with its approved relayer. */
type WalletEnrollmentSimulationCall=Readonly<{from:string;to:string;data:string;gas:string;value:'0x0'}>;
export class HttpsBaseWalletEnrollmentSimulationReader {
 readonly sourceId:string;
 readonly #rpc:ReadOnlyHttpsRpc;
 readonly #call:WalletEnrollmentSimulationCall;
 constructor(configuration:ChainRpcConfiguration,action:{relayer:string;factory:string;callData:string;gasLimit:string},
  fetchImplementation:typeof fetch=fetch){
  const {relayer,factory,callData,gasLimit}=action;
  const address=/^0x[0-9a-f]{40}(?![\s\S])/;
  if(!address.test(relayer)||!address.test(factory)||BigInt(relayer)===0n||BigInt(factory)===0n||relayer===factory||
    !/^0xbead0e44(?:[0-9a-f]{64}){10,13}(?![\s\S])/.test(callData)||
    !/^[1-9][0-9]{0,7}(?![\s\S])/.test(gasLimit)||BigInt(gasLimit)<21_000n||BigInt(gasLimit)>30_000_000n)
   throw Error('Invalid guarded wallet enrollment simulation scope');
  const words=callData.slice(10).match(/.{64}/g)!;
  if(BigInt('0x'+words[1])!==224n||words[6]!==relayer.slice(2).padStart(64,'0')||
    BigInt('0x'+words[7])!==BigInt(words.length-8))throw Error('Guarded enrollment calldata does not match its relayer and guardian list');
  this.#rpc=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
  this.sourceId=this.#rpc.sourceId;
  this.#call=Object.freeze({from:relayer,to:factory,data:callData,gas:'0x'+BigInt(gasLimit).toString(16),value:'0x0'});
 }
 simulate(call:WalletEnrollmentSimulationCall,blockHash:string){
  if(Object.keys(call).length!==5||call.from!==this.#call.from||call.to!==this.#call.to||call.data!==this.#call.data||
    call.gas!==this.#call.gas||call.value!==this.#call.value)throw Error('Wallet enrollment simulation call differs from the bound scope');
  return this.#rpc.request('eth_call',[this.#call,{blockHash,requireCanonical:true}],false,undefined,false,
    undefined,false,undefined,this.#call);
 }
}

/** Read one declared funding address at a canonical checkpoint; no pending balance or writes. */
export class HttpsBaseDeploymentBalanceReader {
 readonly sourceId:string;
 private readonly transport:ReadOnlyHttpsRpc;
 private readonly address:string;
 constructor(configuration:ChainRpcConfiguration,address:string,fetchImplementation:typeof fetch=fetch){
  if(!/^0x[0-9a-f]{40}(?![\s\S])/.test(address)||BigInt(address)===0n)throw Error('Invalid deployment balance address');
  this.address=address;
  this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
  this.sourceId=this.transport.sourceId;
 }
 async request(method:BalanceMethod,params:unknown[]):Promise<unknown>{
  if(method!=='eth_getBalance')throw Error('Unsupported deployment balance request');
  return this.transport.request(method,params,false,undefined,false,undefined,false,this.address);
 }
}

/** ABI-shaped TimelockController hashOperation reads for the two fixed launch calls. */
function baseLaunchOperationHash(data:string):boolean {
  if(!/^0x8065657f(?:[0-9a-f]{576}|[0-9a-f]{640})(?![\s\S])/.test(data))return false;
  const fields=data.slice(10).match(/.{64}/g);
  if(!fields)return false;
  const word=(n:bigint)=>n.toString(16).padStart(64,'0');
  if(!/^0{24}[0-9a-f]{40}$/.test(fields[0]!)||fields[0]===word(0n)||fields[1]!==word(0n)||
     fields[2]!==word(160n)||fields[3]!==word(0n)||fields[4]===word(0n))return false;
  const payload=fields.slice(6).join('');
  const decoded=fields[5]===word(68n)?/^49185194([0-9a-f]{64})0{52}([0-9a-f]{12})0{56}$/.exec(payload):
    fields[5]===word(100n)?/^0174d2af([0-9a-f]{64})([0-9a-f]{64})0{52}([0-9a-f]{12})0{56}$/.exec(payload):null;
  return decoded!==null&&decoded.slice(1).every(value=>BigInt('0x'+value)!==0n);
}

function singlePythFee(data:string):boolean{
  const selector='0xd47eed45',word=(n:bigint)=>n.toString(16).padStart(64,'0');
  if(data.length<10+5*64||data.length>10+4*64+2*16384||!/^0xd47eed45[0-9a-f]+(?![\s\S])/.test(data)||
     !data.startsWith(selector+word(32n)+word(1n)+word(32n)))return false;
  const length=BigInt('0x'+data.slice(10+3*64,10+4*64));
  if(length<1n||length>16384n)return false;
  const padded=((length+31n)/32n)*32n;
  return data.length===10+4*64+Number(padded)*2&&/^0*(?![\s\S])/.test(data.slice(10+4*64+Number(length)*2));
}

/** Single known Pyth Core instance, getUpdateFee only. No state override,
 * eth_call value, updatePriceFeeds or transaction submission. */
export class HttpsPythUpdateFeeReader implements ReserveReader{
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  private readonly target:string;
  constructor(configuration:ChainRpcConfiguration&{target:string},fetchImplementation:typeof fetch=fetch){
    if(!/^0x[0-9a-f]{40}(?![\s\S])/.test(configuration.target)||/^0x0{40}$/.test(configuration.target))
      throw Error('Invalid Pyth fee target');
    this.target=configuration.target;
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.transport.sourceId;
  }
  async request(method:ReserveMethod,params:unknown[]):Promise<unknown>{
    if(method==='eth_call'){
      const input=params[0] as Record<string,unknown>|undefined;
      if(input?.to!==this.target||typeof input.data!=='string'||!singlePythFee(input.data))throw Error('Unsupported Pyth fee call');
    }else if(method!=='eth_getBlockByNumber'&&method!=='eth_chainId')throw Error('Unsupported Pyth fee request');
    return this.transport.request(method,params,true,this.target);
  }
}

/** Bounded finalized-history reader. Existing readers retain their narrower allowlists. */
export class HttpsAutonomousReader implements AutonomousReader {
 readonly sourceId:string;private readonly transport:ReadOnlyHttpsRpc;
 constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch,qualification=false){
  this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation,qualification);this.sourceId=this.transport.sourceId;
 }
 async request(method:AutonomousMethod,params:unknown[]):Promise<unknown>{
  if(!['eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber','eth_getLogs'].includes(method))throw Error('Unsupported autonomous read request');
  return this.transport.request(method,params);
 }
}

/** Reserve observations accept canonical block-hash-pinned reads only. No latest
 * eth_call, state override, caller-selected from/value or transaction submission.
 * Existing chain/bundler readers keep their narrower public method allowlists. */
export class HttpsReserveReader implements ReserveReader {
 readonly sourceId:string;
 private readonly transport:ReadOnlyHttpsRpc;
 constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
  this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.transport.sourceId;
 }
 async request(method:ReserveMethod,params:unknown[]):Promise<unknown>{
  if(!['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call'].includes(method))throw Error('Unsupported read-only reserve RPC request');
  return this.transport.request(method,params);
 }
}

/** Fixed activation-operation hash and native USDC implementation reads. */
export class HttpsBaseLaunchReader implements BaseCustodyReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.transport.sourceId;
  }
  async request(method:CustodyMethod,params:unknown[]):Promise<unknown>{
    if(!['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call','eth_getStorageAt'].includes(method))throw Error('Unsupported read-only launch request');
    return this.transport.request(method,params,false,undefined,true,undefined,true);
  }
}

export interface BaseTreasuryReader extends ReserveReader,ChainReader {
  request(method:TreasuryMethod,params:unknown[]):Promise<unknown>;
}

export interface BaseCustodyReader extends ReserveReader {
  request(method:CustodyMethod,params:unknown[]):Promise<unknown>;
}
/** Canonical read scope; storage access is only Circle's native Base USDC implementation slot. */
export class HttpsBaseReserveCustodyReader implements BaseCustodyReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.transport.sourceId;
  }
  async request(method:CustodyMethod,params:unknown[]):Promise<unknown>{
    if(!['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call','eth_getStorageAt'].includes(method))
      throw Error('Unsupported read-only custody request');
    return this.transport.request(method,params,false,undefined,false,undefined,true);
  }
}
/** Read-only funding checks. Nonce and transaction reads are pinned to one
 * approved sender and the exact supplied deposit transaction hash. */
export class HttpsBaseTreasuryReader implements BaseTreasuryReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  private readonly scope:{sender:string;transactionHash?:string};
  constructor(configuration:ChainRpcConfiguration,scope:{sender:string;transactionHash?:string},fetchImplementation:typeof fetch=fetch){
    if(!/^0x[0-9a-f]{40}(?![\s\S])/.test(scope.sender)||scope.transactionHash!==undefined&&
      !/^0x[0-9a-f]{64}(?![\s\S])/.test(scope.transactionHash))throw Error('Invalid exact treasury read scope');
    this.scope=structuredClone(scope);
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);this.sourceId=this.transport.sourceId;
  }
  async request(method:TreasuryMethod,params:unknown[]):Promise<unknown>{
    if(!['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call','eth_getTransactionCount',
       'eth_getTransactionByHash','eth_getTransactionReceipt'].includes(method)||
       method==='eth_getTransactionReceipt'&&(!this.scope.transactionHash||params[0]!==this.scope.transactionHash))
      throw Error('Unsupported read-only treasury request');
    return this.transport.request(method,params,false,undefined,false,this.scope);
  }
}

/** Settlement reader deliberately excludes bundler and broadcast methods. */
export class HttpsChainReader implements ChainReader {
  readonly sourceId: string;
  private readonly transport: ReadOnlyHttpsRpc;
  constructor(configuration: ChainRpcConfiguration, fetchImplementation: typeof fetch = fetch) {
    this.transport = new ReadOnlyHttpsRpc(configuration, fetchImplementation); this.sourceId = this.transport.sourceId;
  }
  async request(method: Method, params: unknown[]): Promise<unknown> {
    if (!['eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber'].includes(method))
      throw new Error('Unsupported read-only chain RPC request');
    return this.transport.request(method, params);
  }
}

/** Evidence reader for the read-only activated-Base settlement observer. */
export class HttpsBaseSettlementReader implements ChainReader, ReserveReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
    this.sourceId=this.transport.sourceId;
  }
  async request(method:Method|ReserveMethod,params:unknown[]):Promise<unknown>{
    if (!['eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber','eth_getCode','eth_call'].includes(method))
      throw Error('Unsupported read-only Base settlement request');
    return this.transport.request(method,params);
  }
}

/** Allows only finalized read and bounded event discovery methods for the bound ledger writer. */
export class HttpsBaseLedgerWriterReader implements AutonomousReader, ReserveReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
    this.sourceId=this.transport.sourceId;
  }
  async request(method:AutonomousMethod|ReserveMethod,params:unknown[]):Promise<unknown>{
    if (!['eth_chainId','eth_getTransactionReceipt','eth_getBlockByNumber','eth_getCode','eth_call','eth_getLogs'].includes(method))
      throw Error('Unsupported read-only Base ledger writer request');
    return this.transport.request(method,params);
  }
}

/** Pricing only: latest is not a settlement/finality anchor. */
export class HttpsBaseFeeReader implements ReserveReader {
  readonly sourceId:string;
  private readonly transport:ReadOnlyHttpsRpc;
  constructor(configuration:ChainRpcConfiguration,fetchImplementation:typeof fetch=fetch){
    this.transport=new ReadOnlyHttpsRpc(configuration,fetchImplementation);
    this.sourceId=this.transport.sourceId;
  }
  async request(method:ReserveMethod,params:unknown[]):Promise<unknown>{
    if(method==='eth_call'){
      const input=params[0] as Record<string,unknown>|undefined;
      if(input?.to!=='0x420000000000000000000000000000000000000f'||typeof input?.data!=='string'||
        !/^0x(?:f1c7a58b|275aedd2)[0-9a-f]{64}(?![\s\S])/.test(input.data))throw Error('Unsupported Base fee call');
    }else if(method!=='eth_getBlockByNumber'&&method!=='eth_chainId')throw Error('Unsupported Base fee request');
    return this.transport.request(method,params,true);
  }
}

/** Capability diagnostics only; no estimation, sponsorship, signing or submission. */
export class HttpsBundlerReader implements BundlerReader {
  readonly sourceId: string;
  protected readonly transport: ReadOnlyHttpsRpc;
  constructor(configuration: ChainRpcConfiguration, fetchImplementation: typeof fetch = fetch) {
    this.transport = new ReadOnlyHttpsRpc(configuration, fetchImplementation); this.sourceId = this.transport.sourceId;
  }
  async request(method: BundlerMethod, params: unknown[]): Promise<unknown> {
    if (!['eth_chainId','eth_supportedEntryPoints'].includes(method)) throw new Error('Unsupported read-only bundler RPC request');
    return this.transport.request(method, params);
  }
}

export const baseWalletEntryPoint = '0x4337084d9e255ff0702461cf8895ce9e3b5ff108';
export type BaseBundlerGasOperation = Record<'sender' | 'nonce' | 'callData' | 'callGasLimit' | 'verificationGasLimit' |
  'preVerificationGas' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'paymaster' | 'paymasterVerificationGasLimit' |
  'paymasterPostOpGasLimit' | 'paymasterData', string>;

/** Only the Base deployed-account estimate; no state overrides or submission. */
export class HttpsBaseBundlerGasReader extends HttpsBundlerReader {
  async estimate(operation: BaseBundlerGasOperation): Promise<unknown> {
    return this.transport.estimateBaseUserOperation(operation);
  }

  async pimlicoGasPrices(): Promise<unknown> {
    return this.transport.readPimlicoGasPrices();
  }
}

export function parseRpcHeaders(encoded: string | undefined): Record<string,string> | undefined {
  if (!encoded) return undefined;
  let parsed: unknown; try { parsed=JSON.parse(encoded); } catch { throw new Error('Invalid provider header configuration'); }
  if (parsed===null || typeof parsed!=='object' || Array.isArray(parsed) || Object.values(parsed).some(value=>typeof value!=='string'))
    throw new Error('Invalid provider header configuration');
  return parsed as Record<string,string>;
}
