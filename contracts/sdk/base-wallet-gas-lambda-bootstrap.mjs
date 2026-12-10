import { createHash } from 'node:crypto';
import { HttpsBaseLedgerWriterReader } from '../../services/control-foundation/src/chain-rpc.ts';
import { createWalletGasPool } from '../../services/control-foundation/src/base-wallet-gas-pool.ts';
import { gates } from '../../services/control-foundation/src/release.ts';
import { createAwsWalletGasApprovalIssuerHandler,createWalletGasApprovalStagerHandler } from './base-wallet-gas-private-runtime.mjs';
import { createWalletGasReadbackHandler } from './base-wallet-gas-readback.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=/^(?!0{64}$)[a-f0-9]{64}(?![\s\S])/;
const version=/^[1-9][0-9]{0,11}(?![\s\S])/;
const modes={issuer:'orio-base-wallet-gas-approval-prod',stager:'orio-base-wallet-gas-stage-prod'};
const prefix='arn:aws:lambda:us-east-1:720232346199:function:';
const pause=Object.freeze({ok:false,error:'WALLET_GAS_RUNTIME_PAUSED'});
const invalid=()=>Error('Untrusted wallet gas Lambda configuration');
const exact=(value,keys)=>value&&Object.getPrototypeOf(value)===Object.prototype&&
 Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));

function fileBytes(encoded,limit){
 if(typeof encoded!=='string'||encoded.length>Math.ceil(limit/3)*4)throw invalid();
 const bytes=Buffer.from(encoded,'base64');
 if(!bytes.length||bytes.length>limit||bytes.toString('base64')!==encoded)throw invalid();
 return bytes;
}

function provider(sourceId,endpoint,authorization){
 let url;
 try{url=new URL(endpoint);}catch{throw invalid();}
 if(url.protocol!=='https:'||url.username||url.password||url.hash||typeof sourceId!=='string'||!sourceId.length||
    (authorization!==undefined&&(authorization.length>8192||/[\r\n]/.test(authorization))))throw invalid();
 return {sourceId,endpoint,...(authorization?{headers:{authorization}}:{})};
}

/** Read the release material pinned to the workload configuration. Provider
 * credentials are injected at runtime and are absent from the code artifact. */
export function createWalletGasLambda(mode,env,loadConfiguration,loadCa){
 const functionName=modes[mode];
 if(!functionName)throw invalid();
 const readback=env.ORIO_WALLET_GAS_MODE==='READBACK';
 if(!readback&&env.ORIO_WALLET_GAS_MODE!=='ARMED')return async()=>pause;
 if(env.AWS_REGION!=='us-east-1'||env.AWS_LAMBDA_FUNCTION_NAME!==functionName||!version.test(env.AWS_LAMBDA_FUNCTION_VERSION)||
    !digest.test(env.ORIO_WALLET_GAS_CONFIGURATION_SHA256)||(!readback&&!digest.test(env.ORIO_WALLET_GAS_STAGER_CODE_SHA256))||
    env.NODE_TLS_REJECT_UNAUTHORIZED==='0'||
    ['PGHOST','PGHOSTADDR','PGOPTIONS','PGPASSWORD','PGSERVICE','PGSERVICEFILE','PGSSLMODE','DATABASE_URL','ORIO_DATABASE_URL']
     .some(name=>env[name]!==undefined))throw invalid();
 const versionArn=prefix+functionName+':'+env.AWS_LAMBDA_FUNCTION_VERSION;
 const blob=loadConfiguration();
 if(!Buffer.isBuffer(blob)||blob.length>9_000_000||sha(blob)!==env.ORIO_WALLET_GAS_CONFIGURATION_SHA256)throw invalid();
 const config=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(blob));
 if(readback){
  if(!exact(config,['databaseHost','archiveScope','canary'])||
     !exact(config.archiveScope,['bucket','encryptionKeyArn','firstProvider','secondProvider'])||
     !exact(config.canary,['sha256','bytes','versionId']))throw invalid();
  const {databaseHost,archiveScope,canary}=config;
  const first=provider(archiveScope.firstProvider,env.ORIO_WALLET_GAS_RPC_FIRST,env.ORIO_WALLET_GAS_RPC_FIRST_AUTHORIZATION);
  const second=provider(archiveScope.secondProvider,env.ORIO_WALLET_GAS_RPC_SECOND,env.ORIO_WALLET_GAS_RPC_SECOND_AUTHORIZATION);
  const pool=createWalletGasPool(databaseHost,'orio_base_wallet_dispatch_reader',loadCa());
  return createWalletGasReadbackHandler({versionArn,archiveScope,canary,first,second},{connectRead:()=>pool.connect()});
 }
 if(!exact(config,['databaseHost','databaseResourceId','archiveScope','bundler','chain','release',
   'expectedOpeningEvidenceDigest','feeCoverage','trustKey','trustKeySha256',...(mode==='issuer'?['keyArn']:[])]))
  throw invalid();
 const {release,chain,archiveScope}=config;
 if(!exact(chain,['deployment','activation','contractSetDigest','runtimeManifest'])||
    !exact(release,['deployment','approvals','expectedTrustDigest','trustRegistry','gateEvidence'])||
    !exact(release.gateEvidence,gates)||!exact(archiveScope,['bucket','encryptionKeyArn','contractSetDigest','firstProvider','secondProvider'])||
    !exact(config.bundler,['sourceId','pimlicoFeeTier'])||
    !['slow','standard','fast',null].includes(config.bundler.pimlicoFeeTier)||
    !/^0x(?!0{64}$)[a-f0-9]{64}(?![\s\S])/.test(config.expectedOpeningEvidenceDigest))
  throw invalid();
 const first=provider(archiveScope.firstProvider,env.ORIO_WALLET_GAS_RPC_FIRST,env.ORIO_WALLET_GAS_RPC_FIRST_AUTHORIZATION);
 const second=provider(archiveScope.secondProvider,env.ORIO_WALLET_GAS_RPC_SECOND,env.ORIO_WALLET_GAS_RPC_SECOND_AUTHORIZATION);
 if(first.sourceId===second.sourceId||new URL(first.endpoint).hostname===new URL(second.endpoint).hostname||
    ![chain.contractSetDigest,release.expectedTrustDigest,config.trustKeySha256].every(value=>typeof value==='string'&&digest.test(value))||
    release.deployment?.chainId!=='8453'||release.deployment?.mode!=='public-live'||
    archiveScope.contractSetDigest!==chain.contractSetDigest||release.deployment.contractSetDigest!==chain.contractSetDigest)
  throw invalid();
 const bundler={...provider(config.bundler.sourceId,env.ORIO_WALLET_GAS_BUNDLER),
  ...(config.bundler.pimlicoFeeTier===null?{}:{pimlicoFeeTier:config.bundler.pimlicoFeeTier})};
 const stageVersion=mode==='stager'?env.AWS_LAMBDA_FUNCTION_VERSION:env.ORIO_WALLET_GAS_STAGER_VERSION;
 if(!version.test(stageVersion))throw invalid();
 const target={databaseHost:config.databaseHost,databaseResourceId:config.databaseResourceId,
  functionVersionArn:prefix+modes.stager+':'+stageVersion,codeSha256:env.ORIO_WALLET_GAS_STAGER_CODE_SHA256};
 if(!/^db-[A-Z0-9]{8,64}(?![\s\S])/.test(target.databaseResourceId))throw invalid();

 const runtimeManifest=fileBytes(chain.runtimeManifest,65536),trustRegistryBytes=fileBytes(release.trustRegistry,1_048_576);
 const trustKey=fileBytes(config.trustKey,8192);
 if(sha(runtimeManifest)!==chain.contractSetDigest||sha(trustRegistryBytes)!==release.expectedTrustDigest||sha(trustKey)!==config.trustKeySha256)
  throw invalid();
 const authority={chain:{deployment:chain.deployment,activation:chain.activation,contractSetDigest:chain.contractSetDigest,
  runtimeManifest,
  first:new HttpsBaseLedgerWriterReader(first),second:new HttpsBaseLedgerWriterReader(second)},
  release:{deployment:release.deployment,approvals:release.approvals,expectedTrustDigest:release.expectedTrustDigest,
   trustRegistryBytes,
   gateEvidence:Object.fromEntries(gates.map(gate=>[gate,fileBytes(release.gateEvidence[gate],1_048_576)]))},
  expectedOpeningEvidenceDigest:config.expectedOpeningEvidenceDigest,feeCoverageBytes:fileBytes(config.feeCoverage,1_048_576)};
 const ca=loadCa(),reader=createWalletGasPool(target.databaseHost,'orio_base_wallet_dispatch_reader',ca);
 const runtime={versionArn,enabled:true,authority,first,second,bundler,archiveScope,target,trustKey,trustKeySha256:config.trustKeySha256};
 const connectRead=()=>reader.connect();
 if(mode==='issuer')return createAwsWalletGasApprovalIssuerHandler({...runtime,keyArn:config.keyArn},{connectRead});
 const stager=createWalletGasPool(target.databaseHost,'orio_base_wallet_gas_stager',ca);
 return createWalletGasApprovalStagerHandler(runtime,{connectRead,connectStage:()=>stager.connect()});
}
