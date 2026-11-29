'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

// Minimal .env loader (no dependency)
(() => {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const { db } = require('./src/db');
const etl = require('./src/etl');
const metrics = require('./src/metrics');
const ws = require('./src/workspace');
const analyst = require('./src/analyst');
const llm = require('./src/llm');
const { recommendations } = require('./src/recommend');

if (!etl.isImported()) {
  console.log('First run: importing', etl.SOURCE);
  const r = etl.importWorkbook({ keepWorkspace: false });
  console.log('Imported:', JSON.stringify(r));
}

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const STATIC_ALIASES = { '/vendor/chart.umd.js': path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js') };

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
const MAX_BODY = 256 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) { fail(new ws.ValidationError('Request body too large', 413)); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return; done = true;
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data) return resolve({});
      let parsed;
      try { parsed = JSON.parse(data); } catch { return reject(new ws.ValidationError('Invalid JSON body')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(new ws.ValidationError('JSON body must be an object'));
      resolve(parsed);
    });
    req.on('error', fail);
  });
}
const validDate = (s) => (ws.isDate(s) ? s : undefined);
const intId = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0 || n > 2 ** 31) throw new ws.ValidationError('Invalid id'); return n; };
const cid = (v) => String(v || 'default').replace(/[^\w-]/g, '').slice(0, 64) || 'default';

// Per-IP rate limit for the chat endpoint (each call may hit a paid LLM).
const hits = new Map();
function rateLimit(req, max = 30, windowMs = 60_000) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'x'; const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw new ws.ValidationError('Too many messages — wait a minute and try again', 429);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 1000) hits.clear();
}

// ---- routes: [method, regex, handler(params, query, body, req)] ----
const routes = [];
const on = (method, pattern, fn) => routes.push([method, new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn]);

on('GET', '/api/health', () => ({ ok: true, llm: llm.enabled() ? llm.MODEL : null, imported_at: (db.prepare("SELECT value FROM meta WHERE key='imported_at'").get() || {}).value }));
on('GET', '/api/metrics', (p, q) => metrics.compute(validDate(q.get('asOf'))));
on('GET', '/api/recommendations', (p, q) => recommendations(metrics.compute(validDate(q.get('asOf'))), { campaignId: q.get('campaign') || undefined }));
on('POST', '/api/whatif', (p, q, b) => {
  if (!Array.isArray(b.moves) || !b.moves.length) throw new ws.ValidationError('moves[] required: [{from, to, amount}]');
  for (const mv of b.moves) if (!mv.from || !mv.to || !(+mv.amount > 0) || mv.from === mv.to) throw new ws.ValidationError('Each move needs distinct from/to campaigns and a positive amount');
  return metrics.whatIf(b.moves.map((x) => ({ ...x, amount: +x.amount })), { diminishing: b.diminishing ? +b.diminishing : 1.3, asOf: validDate(b.asOf) });
});
on('GET', '/api/window', (p, q) => metrics.windowStats(validDate(q.get('from')), validDate(q.get('to')), q.get('campaign') || null));

on('GET', '/api/owners', () => ws.listOwners());
on('POST', '/api/owners', (p, q, b) => ws.createOwner(b, 'user'));

on('GET', '/api/campaigns', (p, q) => metrics.compute(validDate(q.get('asOf'))).campaigns);
on('POST', '/api/campaigns', (p, q, b) => ws.createCampaign(b, 'user'));
on('GET', '/api/campaigns/:id', (p) => ws.getCampaign(p.id) || null);
on('PATCH', '/api/campaigns/:id', (p, q, b) => ws.updateCampaign(p.id, b, 'user'));
on('DELETE', '/api/campaigns/:id', (p) => (ws.deleteCampaign(p.id, 'user'), { ok: true }));
on('GET', '/api/campaigns/:id/entries', (p) => ws.listEntries(p.id));
on('POST', '/api/campaigns/:id/entries', (p, q, b) => ws.addEntry({ ...b, campaign_id: p.id }, 'user'));
on('DELETE', '/api/entries/:id', (p) => (ws.deleteEntry(p.id, 'user'), { ok: true }));

on('GET', '/api/tasks', (p, q) => ws.listTasks({ status: q.get('status') || undefined, campaign_id: q.get('campaign') || undefined, owner_id: q.get('owner') || undefined }));
on('GET', '/api/tasks/summary', () => ws.taskSummary());
on('POST', '/api/tasks', (p, q, b) => ws.createTask(b, 'user'));
on('POST', '/api/tasks/bulk', (p, q, b) => ws.createTasks(b.tasks, 'user', { dedupe: true }));
on('GET', '/api/tasks/:id', (p) => ws.getTask(intId(p.id)));
on('PATCH', '/api/tasks/:id', (p, q, b) => ws.updateTask(intId(p.id), b, 'user'));
on('DELETE', '/api/tasks/:id', (p) => (ws.deleteTask(intId(p.id), 'user'), { ok: true }));
on('POST', '/api/tasks/:id/items', (p, q, b) => ws.addItem(intId(p.id), b.text, 'user'));
on('PATCH', '/api/items/:id', (p, q, b) => ws.updateItem(intId(p.id), b, 'user'));
on('DELETE', '/api/items/:id', (p) => ws.deleteItem(intId(p.id), 'user'));

on('GET', '/api/activity', (p, q) => ws.activity(q.get('limit') || 100));
on('GET', '/api/workspace/tasks', () => ws.exportTasksWorkspace());
on('POST', '/api/workspace/tasks', (p, q, b) => {
  ws.importTasksWorkspace(b);
  return { ok: true, tasks: ws.listTasks({}) };
});

on('POST', '/api/chat', async (p, q, b, req) => {
  if (typeof b.message !== 'string' || !b.message.trim()) throw new ws.ValidationError('message required');
  if (b.message.length > 2000) throw new ws.ValidationError('Message too long (max 2000 characters)');
  rateLimit(req);
  return analyst.chat(cid(b.conversation_id), b.message, { asOf: validDate(b.asOf) });
});
on('GET', '/api/chat/history', (p, q) => analyst.history(cid(q.get('conversation_id'))));
on('DELETE', '/api/chat/history', (p, q) => { analyst.clear(cid(q.get('conversation_id'))); return { ok: true }; });

on('POST', '/api/admin/reimport', (p, q, b) => {
  if (b.reset && b.confirm !== 'RESET') throw new ws.ValidationError('Factory reset requires {"reset": true, "confirm": "RESET"}');
  const r = etl.importWorkbook({ keepWorkspace: !b.reset }); metrics.invalidate(); return r;
});

// Blocks cross-site writes (CSRF) and DNS rebinding: writes must come from this origin as JSON,
// and the Host header must be a local name (extend with ALLOWED_HOSTS when deploying).
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const VERCEL_HOST = /\.vercel\.app$/i;
const EXTRA_HOSTS = (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
const VERCEL_ENV_HOSTS = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL].filter(Boolean);
function guard(req) {
  const host = req.headers.host || '';
  const allowedOnVercel = process.env.VERCEL && (VERCEL_HOST.test(host) || VERCEL_ENV_HOSTS.includes(host));
  if (!LOCAL_HOST.test(host) && !allowedOnVercel && !EXTRA_HOSTS.includes(host)) throw new ws.ValidationError('Host not allowed', 403);
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) throw new ws.ValidationError('Cross-origin request blocked', 403);
  const site = req.headers['sec-fetch-site'];
  if (site && !['same-origin', 'none'].includes(site)) throw new ws.ValidationError('Cross-site request blocked', 403);
  if (['POST', 'PATCH', 'PUT'].includes(req.method) && !/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new ws.ValidationError('Content-Type must be application/json', 415);
}

async function handleApi(req, res, url) {
  try { guard(req); } catch (e) { return send(res, e.status, { error: e.message }); }
  for (const [method, re, fn] of routes) {
    if (method !== req.method) continue;
    const m = re.exec(url.pathname);
    if (!m) continue;
    try {
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      if (req.headers['x-with-workspace'] === '1' && body && typeof body === 'object' && body._sync) {
        ws.importTasksWorkspace(body._sync);
        delete body._sync;
      }
      const out = await fn(m.groups || {}, url.searchParams, body, req);
      if (out === null || out === undefined) return send(res, 404, { error: 'Not found' });
      if (req.headers['x-with-workspace'] === '1') {
        return send(res, req.method === 'POST' ? 201 : 200, { data: out, _workspace: ws.exportTasksWorkspace() });
      }
      return send(res, req.method === 'POST' ? 201 : 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      return send(res, status, { error: status === 500 ? 'Internal error — see the server log' : e.message });
    }
  }
  return send(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
}

function serveStatic(req, res, url) {
  let file = STATIC_ALIASES[url.pathname];
  if (!file) {
    let rel;
    try { rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); } catch { return send(res, 400, 'Bad request'); }
    if (rel.includes('\0')) return send(res, 400, 'Bad request');
    file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      if (!path.extname(url.pathname)) return fs.readFile(path.join(PUBLIC, 'index.html'), (e2, d2) => (e2 ? send(res, 404, 'Not found') : send(res, 200, d2, { 'Content-Type': MIME['.html'] })));
      return send(res, 404, 'Not found');
    }
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}

function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'Bad request'); }
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  return serveStatic(req, res, url);
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`\n  CampusFest Growth Command Center -> http://localhost:${PORT}`);
    console.log(`  Database: ${require('./src/db').DB_PATH}`);
    console.log(`  AI assistant: deterministic analyst${llm.enabled() ? ` + Gemini (${llm.MODEL})` : ' (set GEMINI_API_KEY in .env to add Gemini for open-ended questions)'}\n`);
  });
}
module.exports = { server, handleRequest };
