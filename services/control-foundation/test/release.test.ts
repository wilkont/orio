import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalBytes,evaluateRelease as verifyRelease,gates,maximumGateEvidenceBytes,releasePolicy } from '../src/release.ts';
import type { Approval,Deployment,TrustedSigner } from '../src/release.ts';

const now=1_800_000_000_000;
const evidence=Object.fromEntries(gates.map(gate=>[gate,Buffer.from(`Synthetic evidence for ${gate}\n`)])) as Record<typeof gates[number],Buffer>;
const evaluateRelease=(deployment:unknown,approvals:unknown,trust:unknown,at:number)=>verifyRelease(deployment,approvals,trust,at,evidence);
function fixture(at=now) {
  const deployment:Deployment={mode:'controlled-live',releaseDigest:'a'.repeat(64),contractSetDigest:'b'.repeat(64),
    projectId:'orio-spc-3-prod',chainId:'8453'};
  const keypairs=gates.map(()=>generateKeyPairSync('ed25519'));
  const trust:TrustedSigner[]=gates.map((gate,i)=>({id:`reviewer-${i}`,principalId:`independent-${i}`,roles:[gate],
    publicKeyPem:keypairs[i]!.publicKey.export({type:'spki',format:'pem'}).toString(),revoked:false}));
  const approvals:Approval[]=gates.map((gate,i)=>{
    const data={...deployment,gate,evidenceDigest:createHash('sha256').update(evidence[gate]).digest('hex'),signerId:trust[i]!.id,issuedAt:at-1000,expiresAt:at+60000};
    return {...data,signature:sign(null,approvalBytes(data),keypairs[i]!.privateKey).toString('base64')};
  });
  return {deployment,trust,approvals,keypairs};
}

test('live finance starts disabled without configured accountable approvals',()=>{
  const f=fixture();
  assert.equal(evaluateRelease(f.deployment,[],[],now).financialEnabled,false);
  assert.equal(evaluateRelease(f.deployment,[],f.trust,now).allowed,false);
});
test('read-only and testnet grant no live financial capabilities',()=>{
  const f=fixture();
  const read=evaluateRelease({...f.deployment,mode:'production-read-only'},[],[],now);
  assert.deepEqual(read.capabilities,['read']);
  assert.equal(read.financialEnabled,false);
  const simulation=evaluateRelease({...f.deployment,mode:'testnet',chainId:'84532'},[],[],now);
  assert.equal(simulation.allowed,true);
  assert.equal(simulation.financialEnabled,false);
  assert.equal(evaluateRelease({...f.deployment,mode:'testnet'},[],[],now).allowed,false);
});
test('five valid distinct gate approvals authorize the exact controlled release',()=>{
  const f=fixture(); const result=evaluateRelease(f.deployment,f.approvals,f.trust,now);
  assert.equal(result.allowed,true); assert.equal(result.financialEnabled,true); assert.deepEqual(result.errors,[]);
});
test('public-live requires fresh public-live signatures from all five gates',()=>{
  const f=fixture(); const deployment={...f.deployment,mode:'public-live'};
  assert.equal(evaluateRelease(deployment,f.approvals,f.trust,now).allowed,false);
  const approvals=f.approvals.map((a,i)=>{
    const data={...a,mode:'public-live' as const};
    return {...data,signature:sign(null,approvalBytes(data),f.keypairs[i]!.privateKey).toString('base64')};
  });
  assert.equal(evaluateRelease(deployment,approvals,f.trust,now).allowed,true);
});
test('approval cannot be replayed against another release, deployment, chain, contracts, or mode',()=>{
  const f=fixture();
  for (const mutation of [{releaseDigest:'c'.repeat(64)},{projectId:'orio-other-prod'},
    {contractSetDigest:'d'.repeat(64)},{chainId:'84532'},{mode:'public-live'}])
    assert.equal(evaluateRelease({...f.deployment,...mutation},f.approvals,f.trust,now).allowed,false);
});
test('modified evidence or signature is rejected',()=>{
  const f=fixture();
  for (const mutation of [{evidenceDigest:'e'.repeat(64)},{signature:'A'.repeat(88)}]) {
    const approvals=f.approvals.map((a,i)=>i===0?{...a,...mutation}:a);
    assert.equal(evaluateRelease(f.deployment,approvals,f.trust,now).allowed,false);
  }
});
test('valid signatures cannot authorize release without the exact gate evidence bytes',()=>{
  const f=fixture();
  const {operations:_,...missing}=evidence;
  for (const invalid of [undefined,missing,{...evidence,extra:Buffer.from('extra')},
    {...evidence,operations:Buffer.from('Different evidence')},
    {...evidence,operations:Buffer.alloc(0)},
    {...evidence,operations:Buffer.alloc(maximumGateEvidenceBytes+1)},
    {...evidence,operations:f.approvals.at(-1)!.evidenceDigest}]) {
    assert.equal(verifyRelease(f.deployment,f.approvals,f.trust,now,invalid).financialEnabled,false);
  }
  assert.equal(verifyRelease({...f.deployment,mode:'production-read-only'},[],[],now).allowed,true);
});
test('release CLI checks the bytes read from disk before reporting a live result',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'orio-release-fixture-'));
  try {
    const {deployment,approvals,trust}=fixture(Date.now());
    const paths=[join(directory,'deployment.json'),join(directory,'approvals.json'),join(directory,'trust.json')];
    await Promise.all([deployment,approvals,trust].map((item,i)=>writeFile(paths[i]!,JSON.stringify(item))));
    await Promise.all(gates.map(gate=>writeFile(join(directory,`${gate}.manifest`),evidence[gate])));
    const pin=createHash('sha256').update(JSON.stringify(trust)).digest('hex');
    const run=(...args:string[])=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url)),'--trust-digest',pin,...paths,...args],{encoding:'utf8'});
    assert.equal(run().status,1);
    const valid=run(directory);
    assert.equal(valid.status,0,valid.stderr);
    assert.equal(JSON.parse(valid.stdout).financialEnabled,true);
    const legal=join(directory,'legal.manifest');
    await writeFile(legal,Buffer.concat([evidence.legal,Buffer.from('\n')]));
    const changed=run(directory);
    assert.equal(changed.status,1);
    assert.equal(JSON.parse(changed.stdout).financialEnabled,false);
    await rm(legal);
    assert.equal(run(directory).status,1);
  } finally {await rm(directory,{recursive:true,force:true});}
});
test('release CLI requires the reviewed trust digest pin for financial modes',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'orio-release-pin-'));
  try {
    const script=fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url));
    const cli=(...args:string[])=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    const reviewed=fixture(Date.now());
    const deploymentPath=join(directory,'deployment.json');
    const approvalsPath=join(directory,'approvals.json');
    const trustPath=join(directory,'trust.json');
    const trustBytes=Buffer.from(JSON.stringify(reviewed.trust));
    // Synthetic stand-in for the digest recorded in an independently reviewed release record.
    const pin=createHash('sha256').update(trustBytes).digest('hex');
    await writeFile(deploymentPath,JSON.stringify(reviewed.deployment));
    await writeFile(approvalsPath,JSON.stringify(reviewed.approvals));
    await writeFile(trustPath,trustBytes);
    await Promise.all(gates.map(gate=>writeFile(join(directory,`${gate}.manifest`),evidence[gate])));
    const files=[deploymentPath,approvalsPath,trustPath,directory];
    const denied=(result:ReturnType<typeof cli>,status=1)=>{
      assert.equal(result.status,status,result.stderr); assert.equal(result.stdout,'');
    };

    const matching=cli('--trust-digest',pin,...files);
    assert.equal(matching.status,0,matching.stderr);
    assert.equal(JSON.parse(matching.stdout).financialEnabled,true);
    assert.equal(cli(...files.slice(0,3),directory,'--trust-digest',pin).status,0);

    const missing=cli(...files);
    denied(missing);
    assert.match(missing.stderr,/require --trust-digest/);
    await writeFile(deploymentPath,JSON.stringify({...reviewed.deployment,mode:'public-live'}));
    denied(cli(...files));
    await writeFile(deploymentPath,JSON.stringify(reviewed.deployment));

    for (const malformed of [pin.toUpperCase(),pin.slice(1),`${pin}0`,`${pin}\n`,` ${pin}`,'','g'.repeat(64)])
      denied(cli('--trust-digest',malformed,...files),2);
    denied(cli(...files,'--trust-digest'),2);
    denied(cli('--trust-digest',pin,'--trust-digest',pin,...files),2);

    const mismatch=cli('--trust-digest','f'.repeat(64),...files);
    denied(mismatch);
    assert.match(mismatch.stderr,/do not match --trust-digest/);

    // Semantically identical but byte-different registry no longer matches the reviewed pin.
    await writeFile(trustPath,JSON.stringify(reviewed.trust,null,2));
    denied(cli('--trust-digest',pin,...files));
    await writeFile(trustPath,Buffer.concat([trustBytes,Buffer.from('\n')]));
    denied(cli('--trust-digest',pin,...files));

    // A caller-substituted registry with self-signed approvals over the unchanged evidence is rejected
    // under the reviewed pin; recomputing a digest from the substituted bytes is not approval.
    const substitute=fixture(Date.now());
    await writeFile(trustPath,JSON.stringify(substitute.trust));
    await writeFile(approvalsPath,JSON.stringify(substitute.approvals));
    denied(cli('--trust-digest',pin,...files));
    denied(cli(...files));

    // Restored reviewed registry with unchanged evidence passes; changed evidence still fails the existing check.
    await writeFile(trustPath,trustBytes);
    await writeFile(approvalsPath,JSON.stringify(reviewed.approvals));
    assert.equal(cli('--trust-digest',pin,...files).status,0);
    await writeFile(join(directory,'custody.manifest'),Buffer.from('Different evidence'));
    const changedEvidence=cli('--trust-digest',pin,...files);
    assert.equal(changedEvidence.status,1);
    assert.equal(JSON.parse(changedEvidence.stdout).financialEnabled,false);
  } finally {await rm(directory,{recursive:true,force:true});}
});
test('release CLI keeps read-only and testnet usage without a pin and enforces a supplied pin',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'orio-release-read-'));
  try {
    const script=fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url));
    const cli=(...args:string[])=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    const {deployment}=fixture();
    const deploymentPath=join(directory,'deployment.json');
    const approvalsPath=join(directory,'approvals.json');
    const trustPath=join(directory,'trust.json');
    await writeFile(approvalsPath,'[]\n');
    await writeFile(trustPath,'[]\n');
    const files=[deploymentPath,approvalsPath,trustPath];
    const pin=createHash('sha256').update('[]\n').digest('hex');

    await writeFile(deploymentPath,JSON.stringify({...deployment,mode:'production-read-only'}));
    const read=cli(...files);
    assert.equal(read.status,0,read.stderr);
    assert.deepEqual(JSON.parse(read.stdout).capabilities,['read']);
    assert.equal(JSON.parse(read.stdout).financialEnabled,false);
    assert.equal(cli('--trust-digest',pin,...files).status,0);
    const wrongPin=cli('--trust-digest','0'.repeat(64),...files);
    assert.equal(wrongPin.status,1); assert.equal(wrongPin.stdout,'');
    assert.equal(cli('--trust-digest','not-a-digest',...files).status,2);

    await writeFile(deploymentPath,JSON.stringify({...deployment,mode:'testnet',chainId:'84532'}));
    const testnet=cli(...files);
    assert.equal(testnet.status,0,testnet.stderr);
    assert.equal(JSON.parse(testnet.stdout).financialEnabled,false);

    await writeFile(deploymentPath,JSON.stringify({...deployment,mode:'testnet'}));
    assert.equal(cli(...files).status,1);
    assert.equal(cli(...files.slice(0,2)).status,2);
  } finally {await rm(directory,{recursive:true,force:true});}
});
test('release CLI reads deployment and approvals as bounded regular strict UTF-8 files',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'orio-release-inputs-'));
  try {
    const script=fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url));
    const cli=(...args:string[])=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    const deploymentPath=join(directory,'deployment.json');
    const approvalsPath=join(directory,'approvals.json');
    const trustPath=join(directory,'trust.json');
    const files=[deploymentPath,approvalsPath,trustPath];
    // Synthetic read-only deployment: approvals are not evaluated, so any denial below comes from reading inputs.
    const deploymentBytes=Buffer.from(JSON.stringify({...fixture().deployment,mode:'production-read-only'}));
    const approvalsBytes=Buffer.from('[]\n');
    const restore=()=>Promise.all([writeFile(deploymentPath,deploymentBytes),writeFile(approvalsPath,approvalsBytes)]);
    await writeFile(trustPath,'[]\n');
    await restore();
    const accepted=()=>{
      const result=cli(...files);
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).capabilities,['read']);
      assert.equal(JSON.parse(result.stdout).financialEnabled,false);
    };
    const rejected=(label:string)=>{
      const result=cli(...files);
      assert.equal(result.status,1,label); assert.equal(result.stdout,'',label);
      assert.match(result.stderr,/unreadable or malformed release evidence/,label);
    };
    accepted();
    // Exactly at the bound is still a valid JSON input.
    await writeFile(approvalsPath,Buffer.concat([approvalsBytes,Buffer.alloc(maximumGateEvidenceBytes-approvalsBytes.length,0x20)]));
    accepted();
    await restore();

    const invalid:[string,Buffer][]=[
      ['empty',Buffer.alloc(0)],
      // Whitespace-padded valid JSON one byte over the bound.
      ['oversized',Buffer.concat([approvalsBytes,Buffer.alloc(maximumGateEvidenceBytes-approvalsBytes.length+1,0x20)])],
      // Invalid UTF-8 inside a JSON string would otherwise be silently replaced with U+FFFD.
      ['invalid UTF-8',Buffer.concat([Buffer.from('["'),Buffer.from([0xff,0xfe]),Buffer.from('"]')])],
      ['truncated UTF-8',Buffer.concat([Buffer.from('["'),Buffer.from([0xe2,0x82]),Buffer.from('"]')])],
    ];
    for (const target of [deploymentPath,approvalsPath]) {
      for (const [name,bytes] of invalid) {
        await writeFile(target,bytes);
        rejected(`${name} ${target}`);
        await restore();
      }
      // Non-regular file: a directory at the input path.
      await rm(target);
      await mkdir(target);
      rejected(`directory ${target}`);
      await rm(target,{recursive:true});
      await restore();
      accepted();
    }
  } finally {await rm(directory,{recursive:true,force:true});}
});
test('release CLI rejects missing, empty, directory and oversized gate manifests',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'orio-release-manifests-'));
  try {
    const script=fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url));
    const {deployment,approvals,trust,keypairs}=fixture(Date.now());
    const paths=[join(directory,'deployment.json'),join(directory,'approvals.json'),join(directory,'trust.json')];
    const trustBytes=Buffer.from(JSON.stringify(trust));
    const pin=createHash('sha256').update(trustBytes).digest('hex');
    await writeFile(paths[0]!,JSON.stringify(deployment));
    await writeFile(paths[1]!,JSON.stringify(approvals));
    await writeFile(paths[2]!,trustBytes);
    const restore=()=>Promise.all(gates.map(gate=>writeFile(join(directory,`${gate}.manifest`),evidence[gate])));
    await restore();
    const cli=()=>spawnSync(process.execPath,[script,'--trust-digest',pin,...paths,directory],{encoding:'utf8'});
    const allowed=()=>{
      const result=cli();
      assert.equal(result.status,0,result.stderr);
      assert.equal(JSON.parse(result.stdout).financialEnabled,true);
    };
    const denied=(label:string)=>{
      const result=cli();
      assert.equal(result.status,1,label); assert.equal(result.stdout,'',label);
      assert.match(result.stderr,/unreadable or malformed release evidence/,label);
    };
    allowed();

    const manifest=join(directory,'security.manifest');
    await rm(manifest);
    denied('missing');
    await writeFile(manifest,Buffer.alloc(0));
    denied('empty');
    await rm(manifest);
    await mkdir(manifest);
    denied('directory');
    await rm(manifest,{recursive:true});
    await writeFile(manifest,Buffer.alloc(maximumGateEvidenceBytes+1,0x61));
    denied('oversized');
    await restore();
    allowed();

    // Exactly at the bound: the reader accepts it and a matching re-signed synthetic approval authorizes release.
    const atLimit=Buffer.alloc(maximumGateEvidenceBytes,0x61);
    const index=gates.indexOf('security');
    const resigned=approvals.map((approval,i)=>{
      if (i!==index) return approval;
      const {signature:_,...data}={...approval,evidenceDigest:createHash('sha256').update(atLimit).digest('hex')};
      return {...data,signature:sign(null,approvalBytes(data),keypairs[i]!.privateKey).toString('base64')};
    });
    await writeFile(manifest,atLimit);
    await writeFile(paths[1]!,JSON.stringify(resigned));
    allowed();
  } finally {await rm(directory,{recursive:true,force:true});}
});
test('expired approvals, future approvals, and invalid clock fail closed',()=>{
  const f=fixture();
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust,now+60000).allowed,false);
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust,now-2000).allowed,false);
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust,NaN).allowed,false);
});
test('one accountable principal or key may approve multiple authorized roles without external reviewers',()=>{
  const f=fixture();
  const samePrincipal=f.trust.map(s=>({...s,principalId:'single-person'}));
  assert.equal(evaluateRelease(f.deployment,f.approvals,samePrincipal,now).allowed,true);
  const oneKey=f.trust.map(s=>({...s,publicKeyPem:f.trust[0]!.publicKeyPem}));
  const approvals=f.approvals.map(a=>({...a,signature:sign(null,approvalBytes(a),f.keypairs[0]!.privateKey).toString('base64')}));
  assert.equal(evaluateRelease(f.deployment,approvals,oneKey,now).allowed,true);
  const owner = { ...f.trust[0]!, principalId: 'owner', roles: [...gates] };
  const ownerApprovals = f.approvals.map(a => {
    const data = { ...a, signerId: owner.id };
    return { ...data, signature: sign(null, approvalBytes(data), f.keypairs[0]!.privateKey).toString('base64') };
  });
  assert.equal(evaluateRelease(f.deployment, ownerApprovals, [owner], now).allowed, true);
  assert.equal(releasePolicy.externalReviewRequired, false);
  assert.equal(evaluateRelease(f.deployment, ownerApprovals.slice(1), [owner], now).allowed, false);
});

test('previous independent-review policy signatures cannot authorize the new policy',()=>{
  const f = fixture();
  const oldApprovals = f.approvals.map((approval, index) => {
    const oldBytes = Buffer.from(approvalBytes(approval).toString('utf8').replace(
      'ORIO-SPC-RELEASE-APPROVAL/v2', 'ORIO-SPC-RELEASE-APPROVAL/v1'));
    return { ...approval, signature: sign(null, oldBytes, f.keypairs[index]!.privateKey).toString('base64') };
  });
  assert.equal(evaluateRelease(f.deployment, oldApprovals, f.trust, now).allowed, false);
});
test('duplicate gate approvals do not substitute for missing gates',()=>{
  const f=fixture();
  assert.equal(evaluateRelease(f.deployment,Array(5).fill(f.approvals[0]),f.trust,now).allowed,false);
});
test('revoked, unknown, and wrong-role signers are rejected',()=>{
  const f=fixture();
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust.map(s=>({...s,revoked:true})),now).allowed,false);
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust.slice(1),now).allowed,false);
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust.map(s=>({...s,roles:['legal']})),now).allowed,false);
});
test('malformed inputs, unsupported algorithms, and additional invalid evidence fail closed',()=>{
  const f=fixture();
  for (const invalid of [null,{},1,{...f.deployment,unknown:true},{...f.deployment,chainId:8453},
    {...f.deployment,releaseDigest:'a'.repeat(64)+'\n'},{...f.deployment,projectId:'orio-spc-3-prod\n'}])
    assert.equal(evaluateRelease(invalid,f.approvals,f.trust,now).allowed,false);
  assert.equal(evaluateRelease(f.deployment,[...f.approvals,{}],f.trust,now).allowed,false);
  assert.equal(evaluateRelease(f.deployment,f.approvals,[...f.trust,f.trust[0]],now).allowed,false);
  const ec=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  assert.equal(evaluateRelease(f.deployment,f.approvals,f.trust.map(s=>({...s,publicKeyPem:ec.publicKey.export({type:'spki',format:'pem'}).toString()})),now).allowed,false);
});
