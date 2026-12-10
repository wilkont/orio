import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { baseGasCloserScope,baseGasCloserConfiguration,baseGasTokenPassword,createBaseGasCloseHandler } from '../src/base-gas-close-runtime.ts';
import { gasDigest } from '../src/gas-policy.ts';

const scope=baseGasCloserScope,request={action:'close-bound-qualification'};
const results={status:'SETTLED',actualNetworkWei:'820',chargeUnits:'820',refundUnits:'1520',
 reasons:[],remainderNumerator:'0',remainderDenominator:'1'};
const rejected={ok:false,error:'BOUND_GAS_CLOSURE_REJECTED'};
function fixture(change?:'identity'|'invalid-result'|'commit'){
 const queries:string[]=[],parameters:(unknown[]|undefined)[]=[];let releases=0,connects=0;
 const client={query:async(sql:string,values?:unknown[])=>{
  queries.push(sql);
  parameters.push(values);
  if(sql.startsWith('SELECT current_database()'))return {rows:[{database:change==='identity'?'orio_control':scope.database,
   login:scope.user,active:scope.user}]};
  if(sql.startsWith('SELECT orio_gas.'))return {rows:[{result:change==='invalid-result'?{...results,chargeUnits:4}:results}]};
  if(sql==='COMMIT'&&change==='commit')throw Error('Private database error');
  return {rows:[]};
 },release:()=>{releases++;}} as unknown as Pick<PoolClient,'query'|'release'>;
 return {handler:createBaseGasCloseHandler(async()=>{connects++;return client;}),queries,parameters,counts:()=>[connects,releases]};
}

test('fixed private action returns only a closure digest after the bound transaction commits',async()=>{
 const f=fixture();
 for(const input of [null,[],{...request,transactionId:'arbitrary'},{...request,approvalDigest:null},
  {...request,approvalDigest:'a'.repeat(64)+'\n'},{...request,approvalDigest:'a'.repeat(64),amount:'5'},
  {action:'prepare'},{action:'sign'},{action:'sql'}])
  assert.deepEqual(await f.handler(input),rejected);
 assert.deepEqual(f.counts(),[0,0]);
 assert.deepEqual(await f.handler(request),{ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',
  closureDigest:gasDigest(results),financialExecutionEnabled:false});
 assert.deepEqual(f.queries.map(q=>q.split(' ').slice(0,2).join(' ')),['BEGIN','SELECT current_database()','SELECT orio_gas.apply_bound_base_close($1)','COMMIT']);
 assert.deepEqual(f.parameters[2],[null]);
 assert.deepEqual(f.counts(),[1,1]);
 const approvalDigest='a'.repeat(64);
 assert.deepEqual(await f.handler({...request,approvalDigest}),{ok:true,scope:'DISPOSABLE_BASE_GAS_QUALIFICATION',
  closureDigest:gasDigest(results),financialExecutionEnabled:false});
 assert.deepEqual(f.parameters[6],[approvalDigest]);
});
test('wrong database identity, malformed closure and unknown commit are rolled back and reported opaquely',async()=>{
 for(const variant of ['identity','invalid-result','commit'] as const){
  const f=fixture(variant);
  assert.deepEqual(await f.handler(request),rejected);
  assert.equal(f.queries.at(-1),'ROLLBACK');assert.deepEqual(f.counts(),[1,1]);
  if(variant==='identity')assert.ok(f.queries.every(sql=>!sql.includes('apply_bound_base_close')));
 }
});
test('token seam pins the fixture and rejects admin credentials and unreadable CA configuration',async()=>{
 const host='orio-base-gas-close-q1.abc123.us-east-1.rds.amazonaws.com',config={host,port:5432 as const,
  database:scope.database,user:scope.user,region:scope.region};
 const good=baseGasTokenPassword(config,async target=>{
  assert.deepEqual(target,{hostname:host,port:5432,username:scope.user,region:scope.region});return 'opaque-fixture-token';
 });
 assert.equal(await good(),'opaque-fixture-token');
 await assert.rejects(baseGasTokenPassword(config,async()=>{throw Error('secret detail');})(),/authentication unavailable/);
 assert.throws(()=>baseGasTokenPassword({...config,user:'postgres'},async()=>''),/token target/);
 assert.throws(()=>baseGasCloserConfiguration({AWS_REGION:scope.region,AWS_LAMBDA_FUNCTION_NAME:scope.functionName,
  ORIO_GAS_CLOSE_MODE:scope.mode,ORIO_DATABASE_HOST:host,ORIO_DATABASE_NAME:scope.database,ORIO_DATABASE_USER:scope.user},
 Buffer.from('untrusted CA')),/qualification configuration/);
});
test('AWS worker draft is paused, published by digest, database-only and has no trigger or signing permission',async()=>{
 const t=JSON.parse(await readFile(new URL('../../../infrastructure/aws/base-gas-close-qualification-worker.json',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(t.Resources).sort(),['DatabaseIngress','Logs','Role','Version','Worker','WorkerGroup']);
 const f=t.Resources.Worker.Properties;
 assert.equal(f.FunctionName,scope.functionName);assert.equal(f.ReservedConcurrentExecutions,0);
 assert.equal(f.Environment.Variables.ORIO_DATABASE_NAME,scope.database);assert.equal(f.Environment.Variables.ORIO_DATABASE_USER,scope.user);
 assert.deepEqual(t.Resources.Version.Properties.CodeSha256,{Ref:'CodeSha256'});
 assert.deepEqual(t.Resources.WorkerGroup.Properties.SecurityGroupEgress,[{IpProtocol:'tcp',FromPort:5432,ToPort:5432,DestinationSecurityGroupId:{Ref:'DatabaseGroup'}}]);
 assert.deepEqual(t.Resources.DatabaseIngress.Properties.SourceSecurityGroupId,{Ref:'WorkerGroup'});
 const s=t.Resources.Role.Properties.Policies[0].PolicyDocument.Statement;
 assert.deepEqual(s.find((line:{Action:unknown})=>line.Action==='rds-db:connect').Resource,
  {'Fn::Sub':'arn:aws:rds-db:us-east-1:720232346199:dbuser:${DatabaseId}/orio_base_gas_worker'});
 assert.equal(JSON.stringify(t).includes('0.0.0.0/0'),false);
 const explicitlyDenied=s.find((line:{Action:unknown})=>Array.isArray(line.Action)&&line.Action.includes('kms:Sign'));
 assert.equal(explicitlyDenied.Effect,'Deny');assert.ok(explicitlyDenied.Action.includes('secretsmanager:GetSecretValue'));
});
