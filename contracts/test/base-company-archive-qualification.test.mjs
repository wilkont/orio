import assert from 'node:assert/strict';
import test from 'node:test';
import {Readable} from 'node:stream';
import {S3Client} from '@aws-sdk/client-s3';
import {Transaction} from 'ethers';
import {prepareCompanyArchiveQualificationFixture} from '../scripts/base-company-archive-qualification-fixture.mjs';

const scope={qualificationId:'1'.repeat(32),bucket:'orio-base-archive-q-fixture1234',
 encryptionKeyArn:'arn:aws:kms:us-east-1:720232346199:key/00000000-0000-4000-8000-000000000001'};
const syntheticCredentials={accessKeyId:'LOCAL_ARCHIVE_FIXTURE',secretAccessKey:'fixture-only-no-remote-use'};

test('the generated qualification fixture crosses both isolated AWS SDK role sessions without private-key export',async()=>{
 let now=Date.parse('2026-12-08T01:00:00.000Z');
 const fixture=await prepareCompanyArchiveQualificationFixture(scope,()=>now);
 const content=new Map(),history=[];
 const client=method=>new S3Client({region:'us-east-1',maxAttempts:1,credentials:syntheticCredentials,
  requestHandler:{async handle(request){
   assert.equal(request.method,method);
   assert.equal(request.hostname,scope.bucket+'.s3.us-east-1.amazonaws.com');
   assert.equal(request.headers['x-amz-expected-bucket-owner'],'720232346199');
   assert.ok(request.path.startsWith('/protected/base/company-bundles/'+fixture.reservationDigest+'/'));
   history.push(request.method);
   let ref=content.get(request.path);
   if(method==='PUT'){
    assert.equal(request.headers['if-none-match'],'*');
    assert.equal(ref,undefined);
    ref={body:Buffer.from(request.body),checksum:request.headers['x-amz-checksum-sha256'],version:'fixture-v'+content.size};
    content.set(request.path,ref);
    if(request.path.endsWith('/signed.json')){
     const {signedTransaction}=JSON.parse(ref.body),native=Transaction.from(signedTransaction);
     assert.equal(native.chainId,8453n);
     assert.equal(native.value,0n);
     assert.equal(native.nonce,9007199254740000);
     assert.ok(native.isSigned());
    }
   }else{
    assert.equal(request.query.versionId,ref.version);
    assert.equal(request.headers['x-amz-checksum-mode'],'ENABLED');
   }
   return {response:{statusCode:200,headers:{'content-type':'application/json',
    'content-length':String(ref.body.length),'x-amz-version-id':ref.version,
    'x-amz-server-side-encryption':'aws:kms','x-amz-server-side-encryption-aws-kms-key-id':scope.encryptionKeyArn,
    'x-amz-checksum-type':'FULL_OBJECT','x-amz-checksum-sha256':ref.checksum},
   body:Readable.from(method==='PUT'?[]:[ref.body])}};
  }}});
 const writer=client('PUT'),reader=client('GET');
 try{
  await assert.rejects(fixture.read(reader),/No exact stored fixture version/);
  await assert.rejects(fixture.write(),/active scoped archive client/);
  const stored=await fixture.write(writer);
  assert.equal(stored.status,'VERSIONED_COMPANY_BUNDLE_ARCHIVE_STORED');
  await assert.rejects(fixture.write(writer),/already attempted/);
  now+=120_000;
  const observed=await fixture.read(reader);
  assert.equal(observed.status,'VERSIONED_COMPANY_BUNDLE_ARCHIVE_VERIFIED');
  assert.equal(observed.submissionVerifiedAt,stored.submissionVerifiedAt);
  assert.equal(observed.verifiedSubmission.submissionArchiveSha256,stored.versions.submission.sha256);
  assert.equal(observed.broadcastAuthorized,false);
  assert.deepEqual(history,['PUT','PUT','GET','GET']);
  const report=JSON.stringify({stored,observed});
  assert.doesNotMatch(report,/signedTransaction|unsignedType2|privateKey/);
 }finally{
  fixture.close();
  writer.destroy();
  reader.destroy();
 }
 await assert.rejects(fixture.read(reader),/active scoped archive client/);
 await assert.rejects(prepareCompanyArchiveQualificationFixture({...scope,bucket:'production-bucket'},()=>now),
  /dedicated qualification archive/);
});
