import { GetPublicKeyCommand,KMSClient,SignCommand } from '@aws-sdk/client-kms';
import { issueHostedWalletGasClosureApproval,stageHostedWalletGasClosure } from './base-wallet-gas-closure.mjs';
import { withHostedBaseWalletGasEvidence } from './base-wallet-gas-evidence.mjs';

const digest=/^(?!0{64}$)[a-f0-9]{64}(?![\s\S])/;
const block=/^[1-9][0-9]{0,18}(?![\s\S])/;
const version=/^(?!null$)[a-zA-Z0-9._~+/=-]{1,1024}(?![\s\S])/;
const functionArn='arn:aws:lambda:us-east-1:720232346199:function:';
const issuerArn=new RegExp('^'+functionArn+'orio-base-wallet-gas-approval-prod:[1-9][0-9]{0,11}(?![\\s\\S])');
const stagerArn=new RegExp('^'+functionArn+'orio-base-wallet-gas-stage-prod:[1-9][0-9]{0,11}(?![\\s\\S])');
const exact=(value,keys)=>value&&Object.getPrototypeOf(value)===Object.prototype&&
 Reflect.ownKeys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const rejected=Object.freeze({ok:false,error:'WALLET_GAS_PRIVATE_ACTION_REJECTED'});

function validateEvidence(evidence){
 if(!exact(evidence,['reference','binding','fromBlock','throughBlock']))
  throw Error('Invalid wallet gas evidence selection');
 const {reference,binding,fromBlock,throughBlock}=evidence;
 if(!exact(reference,['sha256','bytes','versionId'])||typeof reference.sha256!=='string'||!digest.test(reference.sha256)||
    !Number.isSafeInteger(reference.bytes)||reference.bytes<1||reference.bytes>16384||
    typeof reference.versionId!=='string'||!version.test(reference.versionId)||
    !exact(binding,['status','executionRef','admissionDigest','reportSha256','archiveVersion','broadcastAuthorized','financialExecutionEnabled'])||
    binding.status!=='HOSTED_BASE_WALLET_BINDING_RECORDED'||typeof binding.executionRef!=='string'||
    !/^eip155:8453:userop:[a-f0-9]{64}(?![\s\S])/.test(binding.executionRef)||
    typeof binding.admissionDigest!=='string'||!digest.test(binding.admissionDigest)||
    binding.reportSha256!==reference.sha256||binding.archiveVersion!==reference.versionId||
    binding.broadcastAuthorized!==false||binding.financialExecutionEnabled!==false||
    ![fromBlock,throughBlock].every(value=>typeof value==='string'&&block.test(value))||
    BigInt(throughBlock)<BigInt(fromBlock)||BigInt(throughBlock)-BigInt(fromBlock)>=200n)
  throw Error('Invalid exact wallet gas evidence selection');
}

function createPrivateHandler(configuration,ports,phase){
 const {versionArn,enabled=false,authority}=configuration;
 const {archiveScope,first,second,bundler,target}=structuredClone({
  archiveScope:configuration.archiveScope,first:configuration.first,second:configuration.second,
  bundler:configuration.bundler,target:configuration.target,
 });
 const trustKey=Buffer.from(configuration.trustKey);
 const {trustKeySha256,keyArn}=configuration,{connectRead,connectStage,transport,archiveClient,fetchImplementation,clock}=ports;
 const issuing=phase==='issue',action=issuing?'issue-wallet-gas-approval':'stage-wallet-gas-approval';
 if(typeof versionArn!=='string'||!(issuing?issuerArn:stagerArn).test(versionArn)||
    typeof target?.functionVersionArn!=='string'||!stagerArn.test(target.functionVersionArn)||
    (!issuing&&target.functionVersionArn!==versionArn))
  throw Error('Invalid private wallet gas invocation scope');
 return async(event,context)=>{
  try{
   if(enabled!==true||context?.invokedFunctionArn!==versionArn||
      !exact(event,issuing?['action','evidence']:['action','evidence','approval'])||event.action!==action)
    return rejected;
   validateEvidence(event.evidence);
   const {reference,binding,fromBlock,throughBlock}=structuredClone(event.evidence);
   const source={reference,archiveScope,authority,bundler,recovery:{first,second,binding,fromBlock,throughBlock}};
   const common={target,trustKey,trustKeySha256,connectRead,fetchImplementation,clock};
   const approval=issuing?undefined:structuredClone(event.approval);
   const result=await withHostedBaseWalletGasEvidence(source,{connectRead,archiveClient},bound=>issuing
    ?issueHostedWalletGasClosureApproval(bound,{...common,keyArn,transport,approvalIssuanceEnabled:true})
    :stageHostedWalletGasClosure({...bound,approval},{...common,connectStage}));
   return {ok:true,...result};
  }catch{
   return rejected;
  }
 };
}

/** Issuer and stager run under separate identities and must be deployed with
 * distinct permissions. The stager has no signing client. */
export function createWalletGasApprovalIssuerHandler(configuration,ports){
 return createPrivateHandler(configuration,ports,'issue');
}

export function createWalletGasApprovalStagerHandler(configuration,ports){
 return createPrivateHandler(configuration,ports,'stage');
}

/** Bind the private issuer to the regional AWS service and its workload
 * identity. No credential, endpoint, key or algorithm originates in an event. */
export function createAwsWalletGasApprovalIssuerHandler(configuration,ports){
 const client=new KMSClient({region:'us-east-1',endpoint:'https://kms.us-east-1.amazonaws.com',maxAttempts:1});
 const transport={request(method,input){
  if(method==='GetPublicKey')return client.send(new GetPublicKeyCommand(input),{abortSignal:AbortSignal.timeout(5000)});
  if(method==='Sign')return client.send(new SignCommand(input),{abortSignal:AbortSignal.timeout(5000)});
  throw Error('Unsupported wallet gas approval operation');
 }};
 return createWalletGasApprovalIssuerHandler(configuration,{...ports,transport});
}
