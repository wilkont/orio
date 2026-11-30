import assert from 'node:assert/strict';
import { createHash,generateKeyPairSync,sign } from 'node:crypto';
import test from 'node:test';
import { baseGasQualificationApprovalBytes,prepareBaseGasQualificationCommand } from '../src/base-gas-close-preparation.ts';
import { previewFinalizedBaseGas } from '../src/base-gas-reconciliation.ts';
import { fixture,source,time } from './fixtures/base-final-fee.ts';

async function context(){
 const now=(time+15)*1000,input=fixture(),first=source('one'),second=source('two');
 const proof=await previewFinalizedBaseGas(first,second,input);
 const key=generateKeyPairSync('ed25519'),publicKeyPem=Buffer.from(key.publicKey.export({type:'spki',format:'pem'}));
 const trust={publicKeyPem,expectedTrustSha256:createHash('sha256').update(publicKeyPem).digest('hex'),expectedCodeSha256:'f'.repeat(64)};
 const body={transactionId:input.quote.transactionId,operationId:input.operationId,executionRef:proof.cost.executionRef,
  quoteDigest:input.quote.digest,evidenceDigest:proof.cost.evidenceDigest,signedPayloadDigest:'d'.repeat(64),policyDigest:'e'.repeat(64),
  codeSha256:trust.expectedCodeSha256,issuedAt:now-1,expiresAt:now+60000};
 const approval=(patch:Partial<typeof body>={})=>{
  const data={...body,...patch};
  return {...data,signature:sign(null,baseGasQualificationApprovalBytes(data),key.privateKey).toString('base64')};
 };
 return {now,first,second,input,trust,approval};
}
test('authenticates the exact one-use-workload scope and derives cost from the finalized receipts',async()=>{
 const f=await context();
 const result=await prepareBaseGasQualificationCommand(f.first,f.second,f.input,f.approval(),f.trust,()=>f.now);
 assert.equal(result.login,'orio_base_gas_worker');assert.equal(result.cost.executionWei,'700');
 assert.equal(result.cost.l1DataWei,'100');
 assert.match(result.approvalDigest,/^[a-f0-9]{64}$/);
 await assert.rejects(prepareBaseGasQualificationCommand(f.first,f.second,f.input,f.approval({evidenceDigest:'0'.repeat(64)}),f.trust,()=>f.now),/eligible finalized/);
 await assert.rejects(prepareBaseGasQualificationCommand(source('one',{reverted:true}),source('two',{reverted:true}),f.input,f.approval(),f.trust,()=>f.now),/eligible finalized/);
});
test('wrong key or package and expired approval cannot reach either RPC; expiry during observation stops staging',async()=>{
 const f=await context(),nothing={sourceId:'never',async request(){throw Error('Unexpected provider call');}};
 for(const [approval,trust] of [
  [f.approval({expiresAt:f.now}),f.trust],
  [f.approval({expiresAt:f.now+1_000_000}),f.trust],
  [f.approval(),{...f.trust,expectedCodeSha256:'6'.repeat(64)}],
  [f.approval(),{...f.trust,expectedTrustSha256:'6'.repeat(64)}],
 ] as const)await assert.rejects(prepareBaseGasQualificationCommand(nothing,nothing,f.input,approval,trust,()=>f.now),/Untrusted or expired/);
 let reads=0;
 await assert.rejects(prepareBaseGasQualificationCommand(f.first,f.second,f.input,f.approval(),f.trust,
  ()=>reads++===0?f.now:f.now+60_000),/expired during observation/);
});
