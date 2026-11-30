// Runs fplpeek's Netlify functions on the VPS without changing them.
//  - /.netlify/functions/<name>[/...] and /insights[/...] go to netlify/functions/<name>.js|.mjs
//  - v1 functions (exports.handler(event)) and v2 functions (export default (Request)) both work
//  - GET responses are cached in memory for their s-maxage, as Netlify's CDN did, so busy pages
//    don't hit FPL on every view; identical requests in flight share one call
//  - transfer-snapshot runs every 15 minutes (Netlify's schedule "*/15 * * * *")
// Caddy serves the static files and sends only these paths here.
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PORT) || 8096;
const HOST = process.env.HOST || '127.0.0.1';
const SITE_DIR = process.env.SITE_DIR || '/opt/fplpeek/site';
const FN_DIR = path.join(SITE_DIR, 'netlify', 'functions');
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || 'https://fplpeek.com';
const require = createRequire(import.meta.url);

// ---- function loading ------------------------------------------------------------------
const loaded = new Map();
async function load(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return null;
  if (loaded.has(name)) return loaded.get(name);
  let fn = null;
  for (const ext of ['.js', '.cjs', '.mjs']) {
    const file = path.join(FN_DIR, name + ext);
    if (!fs.existsSync(file)) continue;
    if (ext === '.mjs') {
      const mod = await import(pathToFileURL(file).href);
      fn = mod.default ? { v2: mod.default } : mod.handler ? { v1: mod.handler } : null;
    } else {
      const mod = require(file);
      fn = mod.handler ? { v1: mod.handler } : typeof mod.default === 'function' ? { v2: mod.default } : null;
    }
    break;
  }
  loaded.set(name, fn);
  return fn;
}

async function run(fn, { method, url, headers, body }) {
  if (fn.v2) {
    const req = new Request(url, { method, headers, body: ['GET', 'HEAD'].includes(method) ? undefined : body });
    const res = await fn.v2(req, {});
    const out = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: Object.fromEntries(res.headers), body: out };
  }
  const event = {
    path: url.pathname,
    rawUrl: url.href,
    rawQuery: url.search.slice(1),
    httpMethod: method,
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    multiValueQueryStringParameters: [...url.searchParams.keys()].reduce((o, k) => (o[k] = url.searchParams.getAll(k), o), {}),
    body: body?.length ? body.toString('utf8') : null,
    isBase64Encoded: false,
  };
  const r = (await fn.v1(event, {})) || {};
  const raw = r.body ?? '';
  return {
    status: r.statusCode || 200,
    headers: { ...(r.headers || {}) },
    body: r.isBase64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(String(raw)),
  };
}

// ---- small CDN-style cache ---------------------------------------------------------------
const MAX_BYTES = 40 * 1024 * 1024;
const cache = new Map(); // key -> {expires, res, size}
const inflight = new Map();
let cacheBytes = 0;
function ttlOf(headers) {
  const cc = String(headers['cache-control'] || headers['Cache-Control'] || '');
  if (/no-store|private/i.test(cc)) return 0;
  const m = cc.match(/s-maxage=(\d+)/i) || cc.match(/max-age=(\d+)/i);
  return m ? Math.min(Number(m[1]), 86400) : 0;
}
function remember(key, res) {
  const ttl = ttlOf(res.headers);
  if (!ttl || res.status !== 200) return;
  const size = res.body.length;
  if (size > 5 * 1024 * 1024) return;
  if (cache.has(key)) { cacheBytes -= cache.get(key).size; cache.delete(key); }
  cache.set(key, { expires: Date.now() + ttl * 1000, res, size });
  cacheBytes += size;
  for (const [k, v] of cache) { if (cacheBytes <= MAX_BYTES) break; cache.delete(k); cacheBytes -= v.size; }
}
function cached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) { cache.delete(key); cacheBytes -= hit.size; return null; }
  cache.delete(key); cache.set(key, hit); // keep recently used entries
  return hit.res;
}

// ---- HTTP server -------------------------------------------------------------------------
function route(pathname) {
  let m = pathname.match(/^\/\.netlify\/functions\/([a-z0-9-]+)(?:\/.*)?$/i);
  if (m) return m[1];
  if (/^\/insights(?:\/.*)?$/.test(pathname)) return 'insights'; // netlify.toml rewrite
  return null;
}

function send(res, out, extra = {}) {
  const headers = { ...out.headers, ...extra };
  delete headers['content-length']; delete headers['Content-Length'];
  delete headers['transfer-encoding']; delete headers['content-encoding'];
  res.writeHead(out.status, { ...headers, 'Content-Length': out.body.length });
  res.end(res.req.method === 'HEAD' ? undefined : out.body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, PUBLIC_ORIGIN);
    if (url.pathname === '/healthz') return send(res, { status: 200, headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{"ok":true}') });
    const name = route(url.pathname);
    const fn = name && await load(name);
    if (!fn) return send(res, { status: 404, headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('Function not found') });

    const chunks = [];
    for await (const c of req) { chunks.push(c); if (chunks.reduce((n, b) => n + b.length, 0) > 1e6) return send(res, { status: 413, headers: {}, body: Buffer.from('Too large') }); }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const input = { method, url, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])), body: Buffer.concat(chunks) };

    if (method !== 'GET') return send(res, await run(fn, input));
    const key = url.pathname + url.search;
    const hit = cached(key);
    if (hit) return send(res, hit, { 'X-Cache': 'HIT' });
    let p = inflight.get(key);
    if (!p) { p = run(fn, input).finally(() => inflight.delete(key)); inflight.set(key, p); }
    const out = await p;
    remember(key, out);
    send(res, out, { 'X-Cache': 'MISS' });
  } catch (e) {
    console.error('function error', req.url, e);
    if (!res.headersSent) send(res, { status: 500, headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: 'Internal error' })) });
  }
});
server.requestTimeout = 60000;
server.listen(PORT, HOST, () => console.log(`fplpeek functions on http://${HOST}:${PORT}`));

// ---- scheduled function: transfer-snapshot every 15 minutes (UTC quarter hours) ------------
async function snapshot() {
  try {
    const fn = await load('transfer-snapshot');
    if (!fn) return;
    const out = await run(fn, { method: 'POST', url: new URL('/.netlify/functions/transfer-snapshot', PUBLIC_ORIGIN), headers: {}, body: Buffer.alloc(0) });
    console.log('transfer-snapshot:', out.status, out.body.toString('utf8').slice(0, 120));
  } catch (e) { console.error('transfer-snapshot failed:', e.message); }
}
function scheduleNext() {
  const ms = 15 * 60 * 1000, wait = ms - (Date.now() % ms) + 5000;
  setTimeout(() => { snapshot().finally(scheduleNext); }, wait);
}
scheduleNext();
