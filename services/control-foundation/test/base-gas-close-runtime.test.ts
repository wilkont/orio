import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { baseGasCloserScope,baseGasCloserConfiguration,baseGasTokenPassword,createBaseGasCloseHandler,
 createHostedGasCloseHandler,hostedGasCloserScope,createHostedWalletGasCloseHandler,hostedWalletGasCloserScope } from '../src/base-gas-close-runtime.ts';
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

test('hosted closer admits only the exact published version and one approval digest',async()=>{
 const versionArn='arn:aws:lambda:us-east-1:720232346199:function:'+hostedGasCloserScope.functionName+':17';
 const request={action:'close-approved-base-gas',approvalDigest:'f'.repeat(64)};
 const statements:string[]=[];
 let tls=true;
 let projection:Record<string,unknown>=results;
 const client={query:async(sql:string,params?:unknown[])=>{
  statements.push(sql);
  if(sql.includes('current_database'))return {rows:[{database:hostedGasCloserScope.database,
    login:hostedGasCloserScope.user,active:hostedGasCloserScope.user,tls,primary:true}]};
  if(sql.includes('apply_hosted_company_close')){
   assert.deepEqual(params,[request.approvalDigest]);
   return {rows:[{result:projection}]};
  }
  return {rows:[]};
 },release() {}} as unknown as Pick<PoolClient,'query'|'release'>;
 const handler=createHostedGasCloseHandler(versionArn,async()=>client);
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn.replace(':17',':$LATEST')}),rejected);
 assert.deepEqual(await handler({action:request.action},{invokedFunctionArn:versionArn}),rejected);
 assert.deepEqual(await handler({...request,amount:'1'},{invokedFunctionArn:versionArn}),rejected);
 assert.equal(statements.length,0);
 tls=false;
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn}),rejected);
 assert.equal(statements.at(-1),'ROLLBACK');
 assert.ok(statements.every(sql=>!sql.includes('apply_hosted_company_close')));
 tls=true;
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn}),{ok:true,closureDigest:gasDigest(results),
  financialExecutionEnabledByWorker:false});
 assert.equal(statements.at(-1),'COMMIT');
 projection={status:'COMPANY_PAID_BUNDLE_REVERT',actualNetworkWei:'1120',chargeUnits:'0',refundUnits:'2340',customerCharged:false};
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn}),{ok:true,closureDigest:gasDigest(projection),
  financialExecutionEnabledByWorker:false});
 projection={...projection,chargeUnits:'1'};
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn}),rejected);
 assert.equal(statements.at(-1),'ROLLBACK');
});

test('hosted gas worker has only versioned code, PostgreSQL access and zero concurrency',async()=>{
 const t=JSON.parse(await readFile(new URL('../../../infrastructure/aws/base-gas-close-hosted-worker.json',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(t.Resources).sort(),['DatabaseIngress','Logs','Role','Version','Worker','WorkerGroup']);
 const props=t.Resources.Worker.Properties,scope=hostedGasCloserScope;
 assert.equal(props.FunctionName,scope.functionName);
 assert.equal(props.Handler,'src/base-gas-hosted-close-lambda-entry.handler');
 assert.equal(props.ReservedConcurrentExecutions,0);
 assert.equal(props.Environment.Variables.ORIO_DATABASE_NAME,scope.database);
 assert.equal(props.Environment.Variables.ORIO_DATABASE_USER,scope.user);
 assert.deepEqual(props.Code.S3ObjectVersion,{Ref:'ArtifactVersion'});
 assert.deepEqual(t.Resources.Version.Properties.CodeSha256,{Ref:'CodeSha256'});
 assert.deepEqual(t.Resources.WorkerGroup.Properties.SecurityGroupEgress,[{IpProtocol:'tcp',FromPort:5432,ToPort:5432,DestinationSecurityGroupId:{Ref:'DatabaseGroup'}}]);
 const grants=t.Resources.Role.Properties.Policies[0].PolicyDocument.Statement;
 assert.deepEqual(grants.find((line:{Action:unknown})=>line.Action==='rds-db:connect').Resource,
  {'Fn::Sub':'arn:aws:rds-db:us-east-1:720232346199:dbuser:${DatabaseResourceId}/orio_base_gas_close_worker'});
 assert.ok(grants.find((line:{Sid:string})=>line.Sid==='DenySensitiveControlPlane').Action.includes('kms:Sign'));
});

test('the wallet worker applies only a wallet-scoped approval on its published version and private primary',async()=>{
 const scope=hostedWalletGasCloserScope,versionArn='arn:aws:lambda:us-east-1:720232346199:function:'+scope.functionName+':4';
 const context={invokedFunctionArn:versionArn},request={action:'close-approved-base-wallet-gas',approvalDigest:'a'.repeat(64)};
 let identity={database:scope.database,login:String(scope.user),active:String(scope.user),tls:true,primary:true};
 let result:Record<string,unknown>=results;
 let failedCommit=false;
 const calls:string[]=[];
 const client={query:async(sql:string,params?:unknown[])=>{
  if(sql.includes('current_database')){
   calls.push('identity');
   return {rows:[identity]};
  }
  calls.push(sql);
  if(sql==='SELECT orio_gas.apply_hosted_wallet_close($1) AS result'){
   assert.deepEqual(params,[request.approvalDigest]);
   return {rows:[{result}]};
  }
  if(sql==='COMMIT'&&failedCommit)throw Error('Simulated lost commit acknowledgement');
  return {rows:[]};
 },release(){calls.push('RELEASE');}} as unknown as Pick<PoolClient,'query'|'release'>;
 const handler=createHostedWalletGasCloseHandler(versionArn,async()=>client);
 assert.deepEqual(await handler(request,{invokedFunctionArn:versionArn.replace(':4',':$LATEST')}),rejected);
 assert.deepEqual(await handler({...request,action:'close-approved-base-gas'},context),rejected);
 assert.deepEqual(await handler({action:request.action,approvalDigest:request.approvalDigest,chargeUnits:'1'},context),rejected);
 assert.deepEqual(calls,[]);
 identity={...identity,login:hostedGasCloserScope.user,active:hostedGasCloserScope.user};
 assert.deepEqual(await handler(request,context),rejected);
 assert.deepEqual(calls,['BEGIN','identity','ROLLBACK','RELEASE']);
 calls.length=0;
 identity={...identity,login:scope.user,active:scope.user,primary:false};
 assert.deepEqual(await handler(request,context),rejected);
 assert.deepEqual(calls,['BEGIN','identity','ROLLBACK','RELEASE']);
 identity={...identity,primary:true};
 result={status:'COMPANY_PAID_BUNDLE_REVERT',actualNetworkWei:'1120',chargeUnits:'0',refundUnits:'2340',customerCharged:false};
 assert.deepEqual(await handler(request,context),rejected);
 assert.deepEqual(calls.slice(-2),['ROLLBACK','RELEASE']);
 result=results;
 failedCommit=true;
 assert.deepEqual(await handler(request,context),rejected);
 assert.deepEqual(calls.slice(-3),['COMMIT','ROLLBACK','RELEASE']);
 failedCommit=false;
 assert.deepEqual(await handler(request,context),{ok:true,closureDigest:gasDigest(results),financialExecutionEnabledByWorker:false});
 assert.deepEqual(calls.slice(-3),['SELECT orio_gas.apply_hosted_wallet_close($1) AS result','COMMIT','RELEASE']);
});

test('paused wallet worker infrastructure pins the exact version, database identity and private PostgreSQL path',async()=>{
 const t=JSON.parse(await readFile(new URL('../../../infrastructure/aws/base-wallet-gas-close-hosted-worker.json',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(t.Resources).sort(),['DatabaseIngress','Logs','Role','Version','Worker','WorkerGroup']);
 const props=t.Resources.Worker.Properties,scope=hostedWalletGasCloserScope;
 assert.equal(props.FunctionName,scope.functionName);
 assert.equal(props.Handler,'src/base-wallet-gas-hosted-close-lambda-entry.handler');
 assert.equal(props.ReservedConcurrentExecutions,0);
 assert.equal(props.Environment.Variables.ORIO_DATABASE_NAME,scope.database);
 assert.equal(props.Environment.Variables.ORIO_DATABASE_USER,scope.user);
 assert.equal(props.Environment.Variables.ORIO_GAS_CLOSE_MODE,scope.mode);
 assert.deepEqual(props.Code.S3ObjectVersion,{Ref:'ArtifactVersion'});
 assert.deepEqual(t.Resources.Version.Properties.CodeSha256,{Ref:'CodeSha256'});
 assert.deepEqual(t.Resources.WorkerGroup.Properties.SecurityGroupEgress,[{IpProtocol:'tcp',FromPort:5432,ToPort:5432,
  DestinationSecurityGroupId:{Ref:'DatabaseGroup'}}]);
 const grants=t.Resources.Role.Properties.Policies[0].PolicyDocument.Statement as {Action:string|string[];Effect:string;Resource:unknown}[];
 assert.deepEqual(grants.filter(line=>line.Effect==='Allow'&&line.Action==='rds-db:connect').map(line=>line.Resource),
  [{'Fn::Sub':'arn:aws:rds-db:us-east-1:720232346199:dbuser:${DatabaseResourceId}/orio_base_wallet_gas_worker'}]);
 assert.ok(grants.find(line=>line.Effect==='Deny'&&line.Action.includes('kms:Sign'))?.Action.includes('secretsmanager:*'));
 assert.equal(JSON.stringify(t).includes('0.0.0.0/0'),false);
});
