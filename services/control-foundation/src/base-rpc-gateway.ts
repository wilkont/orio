import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { HttpsBaseLedgerWriterReader } from './chain-rpc.ts';

const maximumBodyBytes = 8192;
const maximumConcurrentReads = 8;
const mainnetChainId = '0x2105';

export function baseRpcGatewayReader(env: Readonly<Record<string, string | undefined>>, transport: typeof fetch = fetch) {
  const hostname = env.ORIO_RPC_UPSTREAM_HOST;
  const upstream = env.ORIO_RPC_UPSTREAM_URL;
  const bearer = env.ORIO_RPC_UPSTREAM_BEARER;
  if (!hostname || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*(?![\s\S])/.test(hostname) || typeof upstream !== 'string' ||
      upstream.length > 2048 || (bearer !== undefined && !/^[A-Za-z0-9_.~+/=-]{12,512}(?![\s\S])/.test(bearer)) ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('Invalid Base RPC gateway configuration');
  let url: URL;
  try { url = new URL(upstream); }
  catch { throw Error('Invalid Base RPC gateway configuration'); }
  if (url.protocol !== 'https:' || url.hostname !== hostname || url.username || url.password || url.port || url.hash || url.search)
    throw Error('Invalid Base RPC gateway configuration');
  return new HttpsBaseLedgerWriterReader({ sourceId: hostname, endpoint: url.href, timeoutMs: 4000,
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} }, transport);
}

async function readRpc(req: IncomingMessage) {
  const bytes: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > maximumBodyBytes) throw Error('Request exceeded limit');
    bytes.push(chunk);
  }
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes, size)));
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'id,jsonrpc,method,params')
    throw Error('Invalid JSON-RPC envelope');
  const { id, jsonrpc, method, params } = value as Record<string, unknown>;
  if (id !== 1 || jsonrpc !== '2.0' || typeof method !== 'string' || !Array.isArray(params)) throw Error('Invalid JSON-RPC envelope');
  return { method: method as Parameters<HttpsBaseLedgerWriterReader['request']>[0], params };
}

function respond(res: ServerResponse, status: number, result: object) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify(result));
}

/** HTTP backend for a dedicated private TLS listener. Each process uses one reviewed upstream. */
export function createBaseRpcGateway(reader: HttpsBaseLedgerWriterReader) {
  let active = 0;
  const server = createServer({ requestTimeout: 6000, headersTimeout: 3000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192, keepAliveTimeout: 1000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return respond(res, 200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/' || req.headers['content-type'] !== 'application/json')
      return respond(res, 404, { ok: false });
    if (active >= maximumConcurrentReads) return respond(res, 503, { ok: false });
    active++;
    try {
      let request: Awaited<ReturnType<typeof readRpc>>;
      try { request = await readRpc(req); }
      catch { return respond(res, 400, { ok: false }); }
      const result = await reader.request(request.method, request.params);
      if (request.method === 'eth_chainId' && result !== mainnetChainId) return respond(res, 502, { ok: false });
      respond(res, 200, { jsonrpc: '2.0', id: 1, result });
    } catch {
      respond(res, 502, { ok: false });
    } finally { active--; }
  });
  server.maxConnections = 32;
  return server;
}
