import { open, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { evaluateRelease, gates, maximumGateEvidenceBytes } from '../src/release.ts';

async function evidenceFile(path:string):Promise<Buffer> {
  const handle=await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.size===0 || stat.size>maximumGateEvidenceBytes) throw Error('Invalid evidence file');
    const bytes=Buffer.alloc(stat.size+1);
    let cursor=0;
    while (cursor<bytes.length) {
      const {bytesRead}=await handle.read(bytes,cursor,bytes.length-cursor,cursor);
      if (bytesRead===0) break;
      cursor+=bytesRead;
    }
    if (cursor!==stat.size) throw Error('Evidence file changed during read');
    return bytes.subarray(0,cursor);
  } finally { await handle.close(); }
}

const paths=process.argv.slice(2);
if (paths.length!==3 && paths.length!==4) {
  console.error('Usage: node scripts/check-release.ts deployment.json approvals.json trust-registry.json [gate-evidence-directory]');
  process.exitCode=2;
} else {
  try {
    const [deployment,approvals,trust]=await Promise.all(paths.slice(0,3).map(async path=>JSON.parse(await readFile(path,'utf8')) as unknown));
    const directory=paths[3];
    const evidence=directory===undefined?undefined:Object.fromEntries(await Promise.all(
      gates.map(async gate=>[gate,await evidenceFile(join(directory,`${gate}.manifest`))] as const),
    ));
    const result=evaluateRelease(deployment,approvals,trust,Date.now(),evidence);
    console.log(JSON.stringify(result,null,2));
    process.exitCode=result.allowed?0:1;
  } catch {
    console.error('Release denied: unreadable or malformed release evidence'); process.exitCode=1;
  }
}
