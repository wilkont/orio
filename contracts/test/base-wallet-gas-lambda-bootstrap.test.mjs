import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createWalletGasLambda } from '../sdk/base-wallet-gas-lambda-bootstrap.mjs';

const rejectedRead=()=>assert.fail('Invalid or paused configuration must not establish a runtime');
const armed={ORIO_WALLET_GAS_MODE:'ARMED',AWS_REGION:'us-east-1',
 AWS_LAMBDA_FUNCTION_NAME:'orio-base-wallet-gas-approval-prod',AWS_LAMBDA_FUNCTION_VERSION:'1',
 ORIO_WALLET_GAS_CONFIGURATION_SHA256:'a'.repeat(64),ORIO_WALLET_GAS_STAGER_CODE_SHA256:'b'.repeat(64)};

test('issuer and stager default to paused without loading release inputs or a database CA',async()=>{
 for(const mode of ['issuer','stager']){
  const handler=createWalletGasLambda(mode,{},rejectedRead,rejectedRead);
  assert.deepEqual(await handler({action:'issue-wallet-gas-approval'}),
   {ok:false,error:'WALLET_GAS_RUNTIME_PAUSED'});
 }
});

test('startup rejects AWS identity drift, unsafe database overrides and changed release bytes',()=>{
 for(const change of [{AWS_LAMBDA_FUNCTION_VERSION:'$LATEST'},{AWS_LAMBDA_FUNCTION_NAME:'orio-base-wallet-gas-stage-prod'},
  {AWS_REGION:'us-west-2'},{NODE_TLS_REJECT_UNAUTHORIZED:'0'},{PGPASSWORD:'fixture'}])
  assert.throws(()=>createWalletGasLambda('issuer',{...armed,...change},rejectedRead,rejectedRead),/Untrusted wallet gas Lambda/);
 assert.throws(()=>createWalletGasLambda('issuer',armed,()=>Buffer.from('{}'),rejectedRead),/Untrusted wallet gas Lambda/);
 const badConfig=Buffer.from(JSON.stringify({databaseHost:'unapproved.example'}));
 const pinned={...armed,ORIO_WALLET_GAS_CONFIGURATION_SHA256:createHash('sha256').update(badConfig).digest('hex')};
 assert.throws(()=>createWalletGasLambda('issuer',pinned,()=>badConfig,rejectedRead),/Untrusted wallet gas Lambda/);
});
