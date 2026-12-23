import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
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

/** Strict UTF-8; a BOM is kept so JSON.parse rejects it, matching the previous readFile behaviour. */
const decodeUtf8=(bytes:Buffer)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);

const usage='Usage: node scripts/check-release.ts [--trust-digest <sha256-hex>] deployment.json approvals.json trust-registry.json [gate-evidence-directory]';
const trustDigestPattern=/^[a-f0-9]{64}(?![\s\S])/;

/** Splits the optional --trust-digest pin from positional paths. Undefined means a usage error. */
function parseArguments(args:string[]):{paths:string[],trustDigest:string|undefined}|undefined {
  const paths:string[]=[];
  let trustDigest:string|undefined;
  for (let i=0;i<args.length;i++) {
    const arg=args[i]!;
    if (arg!=='--trust-digest') { paths.push(arg); continue; }
    const value=args[i+1];
    if (trustDigest!==undefined || value===undefined) return undefined;
    trustDigest=value; i++;
  }
  return {paths,trustDigest};
}

const parsed=parseArguments(process.argv.slice(2));
if (parsed===undefined || (parsed.paths.length!==3 && parsed.paths.length!==4)) {
  console.error(usage);
  process.exitCode=2;
} else if (parsed.trustDigest!==undefined && !trustDigestPattern.test(parsed.trustDigest)) {
  console.error('Release denied: --trust-digest must be 64 lowercase hexadecimal SHA-256 characters');
  process.exitCode=2;
} else {
  const {paths,trustDigest}=parsed;
  try {
    const [deployment,approvals]=await Promise.all(paths.slice(0,2).map(async path=>JSON.parse(decodeUtf8(await evidenceFile(path))) as unknown));
    // The registry is read exactly once; the pin, the parser and the evaluator all see these same bytes.
    const trustBytes=await evidenceFile(paths[2]!);
    const mode=deployment!==null && typeof deployment==='object' && !Array.isArray(deployment)
      ? (deployment as Record<string,unknown>).mode : undefined;
    // Only the two non-financial modes may run without a pin; any other mode value fails closed here or in evaluateRelease.
    if (trustDigest===undefined && mode!=='testnet' && mode!=='production-read-only') {
      console.error('Release denied: financial modes require --trust-digest from the independently reviewed release record');
      process.exitCode=1;
    } else if (trustDigest!==undefined && createHash('sha256').update(trustBytes).digest('hex')!==trustDigest) {
      console.error('Release denied: trust registry bytes do not match --trust-digest');
      process.exitCode=1;
    } else {
      const trust=JSON.parse(decodeUtf8(trustBytes)) as unknown;
      const directory=paths[3];
      const evidence=directory===undefined?undefined:Object.fromEntries(await Promise.all(
        gates.map(async gate=>[gate,await evidenceFile(join(directory,`${gate}.manifest`))] as const),
      ));
      const result=evaluateRelease(deployment,approvals,trust,Date.now(),evidence);
      console.log(JSON.stringify(result,null,2));
      process.exitCode=result.allowed?0:1;
    }
  } catch {
    console.error('Release denied: unreadable or malformed release evidence'); process.exitCode=1;
  }
}
