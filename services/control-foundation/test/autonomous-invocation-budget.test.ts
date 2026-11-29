import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openQualificationInvocationBudget,qualificationInvocationLimit} from '../src/autonomous-invocation-budget.ts';

const scope={functionArn:'private-test-worker',codeSha256:'fixture',deadline:1_000_000};
test('qualification budget survives resume and accounts for unknown outcomes and all actions',async()=>{
 const root=await mkdtemp(join(tmpdir(),'orio-invocation-test-'));
 try{
  const path=join(root,'private');
  const first=await openQualificationInvocationBudget(path,scope,false,()=>0);
  assert.equal(await first.reserve('replay-batch'),1);
  const next=await openQualificationInvocationBudget(path,scope,true,()=>0);
  assert.equal(await next.reserve('read-replay-progress'),2);
  assert.equal(await first.reserve('verify-committed-payout'),3);
  assert.equal(await readFile(join(path,'attempt-001'),'utf8'),'replay-batch\n');
  for(let i=4;i<=qualificationInvocationLimit;i++)assert.equal(await next.reserve('replay-batch'),i);
  const resumed=await openQualificationInvocationBudget(path,scope,true,()=>0);
  await assert.rejects(resumed.reserve('verify-committed-payout'),/allowance exhausted/);
  await assert.rejects(openQualificationInvocationBudget(path,scope,false),/EEXIST/);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('qualification budget rejects expired, changed or incomplete scope',async()=>{
 const root=await mkdtemp(join(tmpdir(),'orio-invocation-test-'));
 try{
  const path=join(root,'private');
  const run=await openQualificationInvocationBudget(path,scope,false,()=>scope.deadline-120_000);
  await assert.rejects(run.reserve('read-replay-progress'),/deadline reached/);
  await assert.rejects(openQualificationInvocationBudget(path,{...scope,deadline:2_000_000},true),/differs/);
  await assert.rejects(openQualificationInvocationBudget(path,{...scope,codeSha256:'other'},true),/differs/);
  await writeFile(join(path,'attempt-002'),'unknown',{mode:0o600});
  await assert.rejects(openQualificationInvocationBudget(path,scope,true),/Invalid qualification invocation ledger/);
 }finally{await rm(root,{recursive:true,force:true});}
});
