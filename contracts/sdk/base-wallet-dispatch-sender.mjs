import { baseWalletDispatchWire,consumeHostedBaseWalletDispatchAttempt,prepareAuthorizedHostedBaseWalletDispatch }
 from './base-wallet-dispatch-preparation.mjs';
import { basePackedUserOperationHash } from './base-wallet-signed-operation.mjs';
import { baseWalletDispatchScopeDigest } from '../../services/control-foundation/src/base-wallet-dispatch-release.ts';

const maximumReceiptBytes=4096;
const reconcile='Wallet dispatch outcome is uncertain; reconcile the exact operation';

function dispatchEndpoint(target){
 let endpoint;
 try{endpoint=new URL(target.endpoint);}catch{throw Error('Invalid wallet dispatch transport');}
 const timeoutMs=target.timeoutMs??5000;
 if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.hash||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000)
  throw Error('Invalid wallet dispatch transport');
 const headers=new Headers(target.headers);
 for(const name of headers.keys()){
  if(!['authorization','x-api-key','content-type','accept'].includes(name))
   throw Error('Unsupported wallet dispatch HTTP header');
 }
 headers.set('Content-Type','application/json');
 headers.set('Accept','application/json');
 return {endpoint:endpoint.href,headers,timeoutMs};
}

async function readAcknowledgment(response){
 if(!response.ok||response.redirected||!response.body){
  await response.body?.cancel().catch(()=>{});
  throw Error(reconcile);
 }
 const reader=response.body.getReader();
 const parts=[];
 let length=0,complete=false;
 try{
  while(true){
   const {done,value}=await reader.read();
   if(done){complete=true;break;}
   length+=value.byteLength;
   if(length>maximumReceiptBytes)throw Error(reconcile);
   parts.push(value);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
 }finally{
  if(!complete)await reader.cancel().catch(()=>{});
  reader.releaseLock();
 }
}

async function submitOnce(prepared,operation,bundler,contractSetDigest,connect,clock,fetchImplementation){
 const {endpoint,headers,timeoutMs}=dispatchEndpoint(bundler);
 const wire=baseWalletDispatchWire(operation);
 const userOperationHash=basePackedUserOperationHash(operation);
 const executionRef='eip155:8453:userop:'+userOperationHash.slice(2);
 const claim=prepared.claim;
 const before=clock(),deadline=Number(claim.expiresAtMs);
 if(claim.executionRef!==executionRef||claim.signedRequestDigest!==wire.digest||
    claim.bundlerScopeDigest!==baseWalletDispatchScopeDigest(contractSetDigest,bundler)||
    !Number.isSafeInteger(before)||!Number.isSafeInteger(deadline)||before>=deadline)
  throw Error('Prepared dispatch differs from the exact operation, bundler or deadline');

 await consumeHostedBaseWalletDispatchAttempt(prepared,connect);
 const started=clock();
 if(!Number.isSafeInteger(started)||started<before||started>=deadline)
  throw Error('Wallet dispatch expired after the attempt was recorded; reconcile the exact operation');

 try{
  const response=await fetchImplementation(endpoint,{method:'POST',headers,redirect:'error',credentials:'omit',
   cache:'no-store',keepalive:false,signal:AbortSignal.timeout(Math.min(timeoutMs,deadline-started)),
   body:JSON.stringify(wire.body)});
  const acknowledgment=await readAcknowledgment(response);
  const received=clock();
  if(acknowledgment?.id!==wire.body.id||acknowledgment.jsonrpc!=='2.0'||Object.hasOwn(acknowledgment,'error')||
     acknowledgment.result!==userOperationHash||!Number.isSafeInteger(received)||received<started||received>=deadline)
   throw Error(reconcile);
 }catch{
  throw Error(reconcile);
 }
 return {status:'BASE_WALLET_BUNDLER_ACKNOWLEDGED',executionRef,userOperationHash,
  signedRequestDigest:wire.digest,bundlerScopeDigest:claim.bundlerScopeDigest,
  submitted:true,finalized:false,ledgerPosted:false};
}

/** Private hosted entry. Requires the signed open release, original user signatures and the durable
 * one-time database claim. The runtime supplies trusted provider settings and the database connection. */
export async function dispatchAuthorizedHostedBaseWalletOperation(input,binding,archive,bundler,authority,{
 dispatchEnabled=false,connect,readTransports,fetchImplementation=fetch,
}={}){
 if(dispatchEnabled!==true)throw Error('Hosted wallet dispatch is paused');
 if(typeof connect!=='function')throw Error('A private dispatch database connection is required');
 const clock=input.clock??Date.now;
 const request={...structuredClone({...input,clock:undefined}),clock};
 const target=structuredClone(bundler);
 const prepared=await prepareAuthorizedHostedBaseWalletDispatch(request,binding,archive,target,authority,readTransports);
 const receipt=await submitOnce(prepared,request.operation,target,request.quoteInput.verified.runtime.contractSetDigest,connect,clock,fetchImplementation);
 return {...receipt,feeRoute:prepared.feeRoute};
}

/** Exercise the sender with disconnected fixture ports. Requires an explicit stub for the HTTP exchange. */
export async function rehearseHostedBaseWalletDispatchSender(prepared,operation,bundler,contractSetDigest,{connect,clock,exchange}){
 if(typeof exchange!=='function'||typeof connect!=='function'||typeof clock!=='function')
  throw Error('Disconnected wallet sender rehearsal requires explicit fixture ports');
 return submitOnce(structuredClone(prepared),structuredClone(operation),structuredClone(bundler),
  contractSetDigest,connect,clock,exchange);
}
