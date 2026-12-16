// Local packaging only. No AWS credentials, API calls, deployment or signing.
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const output=resolve(process.argv[2]??'');
if(!process.argv[2]||!output.endsWith('.zip'))throw new Error('Supply an explicit output ZIP filename');
const importer=process.argv[3]==='--autonomous-import';
const gasCloser=process.argv[3]==='--base-gas-close';
const hostedGasCloser=process.argv[3]==='--base-gas-hosted-close';
const walletGasCloser=process.argv[3]==='--base-wallet-gas-hosted-close';
const ledgerInstaller=process.argv[3]==='--base-ledger-install';
const ledgerWriter=process.argv[3]==='--base-ledger-writer';
const hybridIamCanary=process.argv[3]==='--base-ledger-hybrid-iam-canary';
if(process.argv.length>4||(process.argv[3]&&!importer&&!gasCloser&&!hostedGasCloser&&!walletGasCloser&&!ledgerInstaller&&!ledgerWriter&&!hybridIamCanary))
 throw new Error('Invalid package selection');
const entry=hybridIamCanary?'base-ledger-hybrid-iam-canary-lambda-entry':walletGasCloser?'base-wallet-gas-hosted-close-lambda-entry':hostedGasCloser?'base-gas-hosted-close-lambda-entry':
 ledgerWriter?'base-ledger-writer-lambda-entry':ledgerInstaller?'base-ledger-install-lambda-entry':
 gasCloser?'base-gas-close-lambda-entry':importer?'autonomous-import-lambda-entry':'valuation-journal-lambda-entry';
const build=await mkdtemp(join(tmpdir(),'orio-valuation-journal-build-'));
const sha=b=>createHash('sha256').update(b).digest('hex');
try{
 const stage=join(build,'package');await mkdir(join(stage,'config'),{recursive:true});
 const response=await fetch('https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem',{redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw new Error('RDS public CA unavailable');
 const ca=Buffer.from(await response.arrayBuffer());
 if(sha(ca)!=='b1711d12bae51838581281e23b6cb97b1074016873b4dafc80ed14002462dd77')throw new Error('RDS public CA changed; review required');
 await writeFile(join(stage,'config/rds-ca.pem'),ca);
 const config=join(build,'tsconfig.json');
 await writeFile(config,JSON.stringify({extends:join(root,'tsconfig.json'),compilerOptions:{noEmit:false,newLine:'lf',rewriteRelativeImportExtensions:true,rootDir:join(root,'src'),outDir:join(stage,'src')},include:[join(root,'src',entry+'.ts')]}));
 execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'--project',config],{stdio:'inherit'});
 for(const file of ['package.json','package-lock.json'])await writeFile(join(stage,file),(await readFile(join(root,file),'utf8')).replaceAll('\r\n','\n'));
 const userConfig=join(build,'empty-user-config'),globalConfig=join(build,'empty-global-config');
 await writeFile(userConfig,'');await writeFile(globalConfig,'');
 const npmCli=process.platform==='win32'?join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'):resolve(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js');
 execFileSync(process.execPath,[npmCli,'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org/','--userconfig='+userConfig,'--globalconfig='+globalConfig],{cwd:stage,stdio:'inherit'});
 // Import the actual compiled entry with pinned CA and production-only modules.
 // Rejected routes cannot reach token generation, AWS or the database.
 const env=hybridIamCanary?{
  AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:'orio-base-ledger-pq-iam-1234abcd',AWS_LAMBDA_FUNCTION_VERSION:'1',
  ORIO_DATABASE_HOST:'orio-base-ledger-pq-iam-1234abcd.abc123.us-east-1.rds.amazonaws.com',
 }:hostedGasCloser||walletGasCloser?{
  AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:walletGasCloser?'orio-base-wallet-gas-close-prod':'orio-base-gas-close-prod',
  AWS_LAMBDA_FUNCTION_VERSION:'1',ORIO_GAS_CLOSE_MODE:walletGasCloser?'BASE_WALLET_GAS_CLOSURE_BOUND':'BASE_GAS_CLOSURE_BOUND',
  ORIO_DATABASE_HOST:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',
  ORIO_DATABASE_NAME:'orio_base_ledger',ORIO_DATABASE_USER:walletGasCloser?'orio_base_wallet_gas_worker':'orio_base_gas_close_worker',
 }:ledgerWriter?{
  AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:'orio-base-ledger-prod',AWS_LAMBDA_FUNCTION_VERSION:'1',
  ORIO_LEDGER_MODE:'BASE_LEDGER_PAUSED',ORIO_DATABASE_HOST:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',
  ORIO_DATABASE_NAME:'orio_base_ledger',ORIO_DATABASE_USER:'orio_base_ledger_worker',ORIO_LEDGER_INSTALL_AUTHORIZATION_ID:'a'.repeat(64),
 }:ledgerInstaller?{
  AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:'orio-base-ledger-install',AWS_LAMBDA_FUNCTION_VERSION:'1',
  ORIO_LEDGER_MODE:'BASE_LEDGER_INSTALL_BOUND',ORIO_DATABASE_HOST:'orio-base-ledger-prod.abc123.us-east-1.rds.amazonaws.com',
  ORIO_DATABASE_NAME:'orio_base_ledger',ORIO_DATABASE_USER:'orio_base_ledger_install_worker',
  ORIO_LEDGER_INSTALL_AUTHORIZATION_ID:'a'.repeat(64),ORIO_LEDGER_INSTALL_AUTHORIZATION_DIGEST:'b'.repeat(64),
 }:gasCloser?{AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:'orio-base-gas-close-q1',ORIO_GAS_CLOSE_MODE:'SCOPED_BASE_GAS_QUALIFICATION_IAM',
  ORIO_DATABASE_HOST:'orio-base-gas-close-q1.abc123.us-east-1.rds.amazonaws.com',
  ORIO_DATABASE_NAME:'orio_base_gas_qualification',ORIO_DATABASE_USER:'orio_base_gas_worker'}:importer?{
  AWS_REGION:'us-east-1',ORIO_AUTONOMOUS_MODE:'SCOPED_SEPOLIA_IAM',
  ORIO_DATABASE_HOST:'orio-autonomous-qualification-example.abc123.us-east-1.rds.amazonaws.com',
  ORIO_DATABASE_NAME:'orio_control_qualification',ORIO_DATABASE_USER:'orio_autonomous_worker',
  ORIO_AUTONOMOUS_RPC_FIRST:'https://first.example.invalid',ORIO_AUTONOMOUS_RPC_SECOND:'https://second.example.invalid',
  ORIO_AUTONOMOUS_DEPLOYMENT:JSON.stringify({id:'smoke',chainId:'84532',deploymentBlock:'1',masterDecimals:6,
   ...Object.fromEntries(['controller','currency','vault','master','claims','companyRecipient'].map((name,i)=>[name,'0x'+String(i+1).padStart(40,'0')]))})
 }:{AWS_REGION:'us-east-1',AWS_LAMBDA_FUNCTION_NAME:'orio-spc-3-valuation-journal',ORIO_JOURNAL_MODE:'SCOPED_QUALIFICATION_IAM',ORIO_DATABASE_HOST:'orio-spc-3-ledger-ledgerdatabase-sdrgecp35snc.cpa8oeo62tiq.us-east-1.rds.amazonaws.com',ORIO_DATABASE_NAME:'orio_control',ORIO_DATABASE_USER:'orio_valuation_journal'};
 execFileSync(process.execPath,['--input-type=module','-e',`import assert from 'node:assert/strict';const {handler}=await import('./src/${entry}.js');assert.equal((await handler({version:'1',action:'sign'})).ok,false);console.log('Compiled Lambda entry rejected unsupported invocation');`],{cwd:stage,stdio:'inherit',env});
 await mkdir(resolve(output,'..'),{recursive:true});
 const zip=`import os,sys,zipfile\nroot,out=sys.argv[1:]\nwith zipfile.ZipFile(out,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:\n for base,dirs,files in os.walk(root):\n  dirs.sort()\n  for name in sorted(files):\n   path=os.path.join(base,name)\n   if os.path.islink(path): raise RuntimeError('Symlink in artifact')\n   info=zipfile.ZipInfo(os.path.relpath(path,root).replace(os.sep,'/'),(2026,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED;info.external_attr=0o100644<<16\n   with open(path,'rb') as f:z.writestr(info,f.read())\n`;
 execFileSync(process.platform==='win32'?'python':'python3',['-c',zip,stage,output],{stdio:'inherit'});
 const bytes=await readFile(output);
 const inspect=`import hashlib,json,sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
 exact=hashlib.sha256()
 normalized=hashlib.sha256()
 names=archive.namelist()
 if len(names)!=len(set(names)): raise RuntimeError('Duplicate artifact member')
 for name in sorted(names):
  payload=archive.read(name)
  # Only compiled JavaScript can retain source checkout newlines in template strings.
  comparable=payload.replace(b'\\r\\n',b'\\n') if name.startswith('src/') and name.endswith('.js') else payload
  for accumulator,data in [(exact,payload),(normalized,comparable)]:
   accumulator.update(name.encode('utf-8')+b'\\0'+hashlib.sha256(data).digest())
 print(json.dumps({'memberCount': len(names), 'exactContentSha256': exact.hexdigest(),
                   'newlineNormalizedContentSha256': normalized.hexdigest()}))
`;
 const contents=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-c',inspect,output],{encoding:'utf8'}));
 const receipt={kind:hybridIamCanary?'ORIO_BASE_LEDGER_HYBRID_IAM_CANARY_BUILD':walletGasCloser?'ORIO_BASE_WALLET_GAS_HOSTED_CLOSE_LAMBDA_BUILD':hostedGasCloser?'ORIO_BASE_GAS_HOSTED_CLOSE_LAMBDA_BUILD':ledgerWriter?'ORIO_BASE_LEDGER_WRITER_LAMBDA_BUILD':ledgerInstaller?'ORIO_BASE_LEDGER_INSTALL_LAMBDA_BUILD':gasCloser?'ORIO_BASE_GAS_CLOSE_LAMBDA_BUILD':importer?'ORIO_AUTONOMOUS_IMPORT_LAMBDA_BUILD':'ORIO_VALUATION_JOURNAL_LAMBDA_BUILD',
  sha256:sha(bytes),codeSha256Base64:createHash('sha256').update(bytes).digest('base64'),bytes:bytes.length,...contents,handler:'src/'+entry+'.handler',
  runtime:'nodejs24.x',databaseAuthority:hybridIamCanary?'ONE_ISOLATED_READ_ONLY_IAM_ROLE':walletGasCloser?'ONE_BOUND_HOSTED_WALLET_GAS_CLOSE_FUNCTION':hostedGasCloser?'ONE_BOUND_HOSTED_GAS_CLOSE_FUNCTION':ledgerWriter?'ONE_BOUND_BASE_SETTLEMENT_DEPLOYMENT':ledgerInstaller?'ONE_BOUND_LEDGER_INSTALL_FUNCTION':gasCloser?'ONE_BOUND_QUALIFICATION_FUNCTION':importer?'BOUND_QUALIFICATION_DEPLOYMENT':'THREE_AUTHORITY_SCOPED_FUNCTIONS_ONLY',
  financialExecutionEnabled:false,lockSha256:sha(await readFile(join(stage,'package-lock.json')))};
 await writeFile(output+'.json',JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt));
}finally{await rm(build,{recursive:true,force:true});}
