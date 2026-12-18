import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalBytes,evaluateRelease as verifyRelease,gates,maximumGateEvidenceBytes,prepareReleaseSigningRequests,releasePolicy } from '../src/release.ts';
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
    const run=(...args:string[])=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/check-release.ts',import.meta.url)),...paths,...args],{encoding:'utf8'});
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
test('prepared owner signing requests round-trip into the exact public-live release and fail closed otherwise',()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const owner:TrustedSigner={id:'owner',principalId:'owner',roles:[...gates],
    publicKeyPem:publicKey.export({type:'spki',format:'pem'}).toString(),revoked:false};
  const pin=(signers:unknown[])=>{const bytes=Buffer.from(JSON.stringify(signers));
    return {bytes,digest:createHash('sha256').update(bytes).digest('hex')};};
  const trust=pin([owner]);
  const deployment:Deployment={mode:'public-live',releaseDigest:'a'.repeat(64),contractSetDigest:'b'.repeat(64),
    projectId:'orio-spc-3-prod',chainId:'8453'};
  const prepare=(d:unknown=deployment,e:unknown=evidence,bytes=trust.bytes,digest=trust.digest,
    id='owner',from=now-1000,to=now+60000)=>prepareReleaseSigningRequests(d,e,bytes,digest,id,from,to);

  const prepared=prepare();
  assert.equal(prepared.approvalsSigned,false);
  assert.equal(prepared.financialExecutionEnabled,false);
  assert.equal(prepared.principalId,'owner');
  assert.deepEqual(prepared.requests.map(r=>r.approval.gate),[...gates]);
  const approvals=prepared.requests.map(({approval,signingBytesBase64,signingBytesSha256})=>{
    const bytes=Buffer.from(signingBytesBase64,'base64');
    assert.deepEqual(bytes,approvalBytes(approval));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),signingBytesSha256);
    return {...approval,signature:sign(null,bytes,privateKey).toString('base64')};
  });
  assert.equal(verifyRelease(deployment,approvals,[owner],now,evidence).financialEnabled,true);
  assert.equal(verifyRelease(deployment,approvals.slice(1),[owner],now,evidence).allowed,false);
  assert.equal(verifyRelease(deployment,approvals,[owner],now,{...evidence,legal:Buffer.from('changed\n')}).allowed,false);

  assert.throws(()=>prepare({...deployment,mode:'controlled-live'}));
  assert.throws(()=>prepare(deployment,{...evidence,operations:Buffer.alloc(0)}),/Missing exact operations evidence/);
  assert.throws(()=>prepare(deployment,evidence,trust.bytes,'f'.repeat(64)));
  assert.throws(()=>prepare(deployment,evidence,trust.bytes,trust.digest,'unknown-owner'),/all five release roles/);
  assert.throws(()=>prepare(deployment,evidence,trust.bytes,trust.digest,'owner',now,now));
  for (const signer of [{...owner,revoked:true},{...owner,roles:gates.slice(1)}]) {
    const other=pin([signer]);
    assert.throws(()=>prepare(deployment,evidence,other.bytes,other.digest),/all five release roles/);
  }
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
