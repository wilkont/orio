import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseLedgerRolePolicy, verifyBaseLedgerRoleInventory } from '../src/base-ledger-policy.ts';

const resourceId='db-ABC123DEF456',now=1_800_000_000_000;
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const fixture=(identity:'installer'|'writer')=>{
 const expected=baseLedgerRolePolicy(identity,resourceId);
 const archive={observedAt:now-1000,accountId:'720232346199',
  role:{arn:expected.roleArn,trust:structuredClone(expected.trust),permissionsBoundary:null as string|null},
  attachedPolicies:[] as string[],inlinePolicies:[{name:'OrioBaseLedgerExactRuntime',document:structuredClone(expected.permissions)}],
  roleConsumers:[expected.functionArn]};
 const verify=(doc=archive)=>{
  const bytes=Buffer.from(JSON.stringify(doc));
  return verifyBaseLedgerRoleInventory({identity,databaseResourceId:resourceId,expectedEvidenceDigest:sha(bytes),bytes,now});
 };
 return {expected,archive,verify};
};
test('two exact identity policies separate RDS logins, CloudWatch logs and Lambda service ENI maintenance',()=>{
 const a=fixture('installer'),b=fixture('writer');
 assert.notEqual(a.expected.dbUserArn,b.expected.dbUserArn);
 for(const f of [a,b]){
  const result=f.verify();
  assert.equal(result.status,'EXACT_BASE_LEDGER_IDENTITY_POLICY_MATCHED');
  assert.equal(result.livePermissionVerificationRequired,true);
  assert.equal(result.financialExecutionEnabled,false);
  const policy=f.expected.permissions.Statement;
  assert.equal(policy.find(p=>p.Sid==='DenyVpcNetworkApisFromFunctionCode')?.Condition?.ArnEquals['lambda:SourceFunctionArn'],f.expected.functionArn);
  assert.ok(policy.find(p=>p.Sid==='DenySensitiveControlPlane')?.Action.includes('kms:Sign'));
  // AWS may reorder policy statements or lists without changing authority.
  f.archive.inlinePolicies[0]!.document.Statement.reverse();
  assert.equal(f.verify().policyDigest,result.policyDigest);
 }
});
test('mismatched physical login, managed policy, function consumer, trust and source condition fail closed',()=>{
 const f=fixture('writer');
 for(const mutate of [
  (a:typeof f.archive)=>{a.attachedPolicies.push('arn:aws:iam::aws:policy/AdministratorAccess');},
  (a:typeof f.archive)=>{a.roleConsumers.push('arn:aws:lambda:us-east-1:720232346199:function:unrelated');},
  (a:typeof f.archive)=>{a.role.trust.Statement[0]!.Principal.Service='ec2.amazonaws.com';},
  (a:typeof f.archive)=>{a.role.permissionsBoundary='arn:aws:iam::720232346199:policy/other';},
  (a:typeof f.archive)=>{a.inlinePolicies[0]!.document.Statement[0]!.Resource='*';},
  (a:typeof f.archive)=>{a.inlinePolicies[0]!.document.Statement.splice(3,1);},
  (a:typeof f.archive)=>{a.observedAt=now-300001;},
 ]){
  const changed=structuredClone(f.archive);mutate(changed);
  assert.throws(()=>f.verify(changed),/scope|time did not verify/);
 }
 const bytes=Buffer.from(JSON.stringify(f.archive));
 assert.throws(()=>verifyBaseLedgerRoleInventory({identity:'writer',databaseResourceId:resourceId,bytes,
  expectedEvidenceDigest:'a'.repeat(64),now}),/pinned document/);
 assert.throws(()=>verifyBaseLedgerRoleInventory({identity:'writer',databaseResourceId:'db-ABC123RESTORE',bytes,
  expectedEvidenceDigest:sha(bytes),now}),/exact scope/);
});
test('offline role inventory CLI fingerprints both inputs and never overwrites an evidence report',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'orio-role-inventory-'));
 try{
  const installer=Buffer.from(JSON.stringify({...fixture('installer').archive,observedAt:Date.now()}));
  const writer=Buffer.from(JSON.stringify({...fixture('writer').archive,observedAt:Date.now()}));
  const first=join(dir,'installer.json'),second=join(dir,'writer.json'),out=join(dir,'read-only-report.json');
  await Promise.all([writeFile(first,installer),writeFile(second,writer)]);
  const script=fileURLToPath(new URL('../scripts/verify-base-ledger-role-inventory.ts',import.meta.url));
  const args=[script,resourceId,first,sha(installer),second,sha(writer),out];
  const run=()=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:10000});
  assert.equal(run().status,0);
  const report=await readFile(out,'utf8');
  assert.equal(JSON.parse(report).awsRuntimePermissionVerified,false);
  assert.equal(run().status,1);
  assert.equal(await readFile(out,'utf8'),report);
  await writeFile(first,Buffer.concat([installer,Buffer.from('\n')]));
  assert.equal(spawnSync(process.execPath,[...args.slice(0,-1),join(dir,'must-not-exist.json')],{timeout:10000}).status,1);
  await assert.rejects(readFile(join(dir,'must-not-exist.json')), {code:'ENOENT'});
 }finally{await rm(dir,{recursive:true,force:true});}
});
