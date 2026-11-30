import { open, writeFile } from 'node:fs/promises';
import { HttpsReserveReader, parseRpcHeaders } from '../src/chain-rpc.ts';
import { maximumRuntimeManifestBytes, verifyRuntimeContractEvidence } from '../src/runtime-contract-evidence.ts';

const [manifest,chainId,contractSetDigest,output]=process.argv.slice(2);
if (process.argv.length!==6 || !manifest?.endsWith('.json') || !chainId || !contractSetDigest || !output?.endsWith('.json')) {
  console.error('Usage: node scripts/verify-runtime-contracts.ts manifest.json chain-id expected-contract-set-digest new-evidence.json');
  process.exitCode=2;
} else {
  try {
    const reader=(suffix:'FIRST'|'SECOND')=>{
      const endpoint=process.env[`ORIO_RUNTIME_RPC_${suffix}`];
      if (!endpoint) throw Error('Missing verifier provider');
      const url=new URL(endpoint);
      const headers=parseRpcHeaders(process.env[`ORIO_RUNTIME_RPC_${suffix}_HEADERS`]);
      return new HttpsReserveReader(headers ? {sourceId:url.hostname,endpoint,headers} : {sourceId:url.hostname,endpoint});
    };
    const file=await open(manifest,'r');
    const bytes=await (async()=>{
      try {
        const stat=await file.stat();
        if (!stat.isFile() || stat.size<1 || stat.size>maximumRuntimeManifestBytes) throw Error('Invalid runtime manifest file');
        const buffer=Buffer.alloc(stat.size+1);
        let offset=0;
        while (offset<buffer.length) {
          const {bytesRead}=await file.read(buffer,offset,buffer.length-offset,offset);
          if (bytesRead===0) break;
          offset+=bytesRead;
        }
        if (offset!==stat.size) throw Error('Runtime manifest file changed during read');
        return buffer.subarray(0,offset);
      } finally {await file.close();}
    })();
    const evidence=await verifyRuntimeContractEvidence({chainId,contractSetDigest},bytes,reader('FIRST'),reader('SECOND'));
    await writeFile(output,JSON.stringify({...evidence,verifiedAt:new Date().toISOString()},null,2)+'\n',{flag:'wx',mode:0o600});
    console.log('Verified listed runtime bytes at a common finalized block. No activation authorized.');
  } catch {
    console.error('Runtime evidence rejected: verify manifest, provider compatibility, finalized block and deployed bytes.');
    process.exitCode=1;
  }
}
