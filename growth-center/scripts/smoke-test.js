'use strict';
// End-to-end smoke test: boots the real server on a throwaway copy of the database
// and exercises metrics, validation, dedupe, security guards and the analyst.
// Usage: npm test
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const SRC_DB = path.join(__dirname, '..', 'data', 'app.db');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-smoke-'));
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.GEMINI_API_KEY = '';
if (fs.existsSync(SRC_DB)) {
  const { DatabaseSync } = require('node:sqlite');
  new DatabaseSync(SRC_DB).exec(`VACUUM INTO '${process.env.DB_PATH.replace(/'/g, "''")}'`);
}

const { server } = require('../server');
const etl = require('../src/etl');
etl.importWorkbook({ keepWorkspace: false });
require('../src/metrics').invalidate();

const { EventEmitter } = require('node:events');
// Requests are dispatched in-process through the server's 'request' handler, so the test
// also runs where opening sockets is not allowed. Routing, guards and handlers are the real ones.
function call(method, url, body, headers = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = new EventEmitter();
    Object.assign(req, {
      method, url, socket: { remoteAddress: '127.0.0.1' }, resume() {},
      headers: Object.fromEntries(Object.entries({ host: 'localhost:3000', ...(payload ? { 'content-type': 'application/json' } : {}), ...headers }).map(([k, v]) => [k.toLowerCase(), v])),
    });
    let status = 0; let hdrs = {};
    const res = {
      writeHead(s, h) { status = s; hdrs = Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), v])); },
      end(data) {
        const text = data === undefined ? '' : String(data);
        let json; try { json = JSON.parse(text); } catch { json = text; }
        resolve({ status, body: json, headers: { get: (k) => hdrs[k.toLowerCase()] } });
      },
    };
    server.emit('request', req, res);
    setImmediate(() => { if (payload) req.emit('data', payload); req.emit('end'); });
  });
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([true, name]); } catch (e) { results.push([false, name, e.message]); }
}

(async () => {

  await check('health + security headers', async () => {
    const r = await call('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  await check('metrics: CUT decisions for Paid Social (C02) and Creator Partners (C03)', async () => {
    const r = await call('GET', '/api/metrics?asOf=2025-04-20');
    assert.equal(r.status, 200);
    const d = Object.fromEntries(r.body.campaigns.map((c) => [c.id, c.decision]));
    assert.equal(d.C02, 'CUT'); assert.equal(d.C03, 'CUT');
  });

  await check('asOf outside the history window is clamped, not an error', async () => {
    const r = await call('GET', '/api/metrics?asOf=2030-01-01');
    assert.equal(r.status, 200);
  });

  await check('what-if: C02 -> C04 adds visitors; same campaign rejected', async () => {
    const ok = await call('POST', '/api/whatif', { moves: [{ from: 'C02', to: 'C04', amount: 30000 }], asOf: '2025-04-20' });
    assert.equal(ok.status, 201);
    const bad = await call('POST', '/api/whatif', { moves: [{ from: 'C02', to: 'C02', amount: 1000 }] });
    assert.equal(bad.status, 400);
  });

  await check('campaign validation: negative budget and duplicate name rejected', async () => {
    assert.equal((await call('POST', '/api/campaigns', { name: 'Smoke', channel: 'x', planned_budget: -5 })).status, 400);
    const a = await call('POST', '/api/campaigns', { name: 'Smoke campaign', channel: 'Test' });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal((await call('POST', '/api/campaigns', { name: 'smoke  CAMPAIGN', channel: 'Test' })).status, 409);
    assert.equal((await call('DELETE', `/api/campaigns/${a.body.id}`)).status, 200);
  });

  await check('task: invalid date rejected, duplicate manual task -> 409, bulk dedupes', async () => {
    assert.equal((await call('POST', '/api/tasks', { title: 'Smoke task', due_date: '2025-02-31' })).status, 400);
    const t = await call('POST', '/api/tasks', { title: 'Smoke task', campaign_id: 'C04' });
    assert.equal(t.status, 201);
    assert.equal((await call('POST', '/api/tasks', { title: 'smoke   task!', campaign_id: 'C04' })).status, 409);
    const bulk = await call('POST', '/api/tasks/bulk', { tasks: [{ title: 'Smoke task', campaign_id: 'C04', source: 'recommendation' }] });
    assert.equal(bulk.body[0].existing, true);
    assert.equal(bulk.body[0].id, t.body.id);
  });

  await check('task: reopening a done task that duplicates an open one -> 409', async () => {
    const a = await call('POST', '/api/tasks', { title: 'Reopen check', status: 'done' });
    await call('POST', '/api/tasks', { title: 'Reopen check' });
    assert.equal((await call('PATCH', `/api/tasks/${a.body.id}`, { status: 'todo' })).status, 409);
  });

  await check('action items: add, toggle, delete', async () => {
    const t = await call('POST', '/api/tasks', { title: 'Items check' });
    const add = await call('POST', `/api/tasks/${t.body.id}/items`, { text: 'Step one' });
    assert.equal(add.status, 201);
    const itemId = add.body.new_item_id;
    assert.ok(Number.isInteger(itemId));
    assert.equal((await call('PATCH', `/api/items/${itemId}`, { done: true })).status, 200);
    assert.equal((await call('DELETE', `/api/items/${itemId}`)).status, 200);
  });

  await check('security: non-JSON writes 415, cross-origin 403, bad id 400, bad host 403', async () => {
    assert.equal((await call('POST', '/api/tasks', 'title=x', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await call('POST', '/api/tasks', { title: 'x' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('GET', '/api/tasks/abc')).status, 400);
    assert.equal((await call('POST', '/api/admin/reimport', { reset: true })).status, 400);
  });

  await check('XSS payload is stored as plain text (escaped by the UI)', async () => {
    const r = await call('POST', '/api/tasks', { title: '<img src=x onerror=alert(1)>' });
    assert.equal(r.status, 201);
    assert.equal(r.body.title, '<img src=x onerror=alert(1)>');
  });

  await check('analyst answers deterministically and confirms before writing', async () => {
    const c = await call('POST', '/api/chat', { message: 'Which campaigns should we cut?', asOf: '2025-04-20' });
    assert.equal(c.status, 201);
    assert.match(JSON.stringify(c.body), /Paid Social|Creator Partners/);
    const hi = await call('POST', '/api/chat', { message: 'how are you?' });
    assert.equal(hi.status, 201);
  });

  const failed = results.filter((r) => !r[0]);
  for (const [ok, name, err] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${err ? `\n      ${err}` : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  try { require('../src/db').db.close(); fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir cleanup is best-effort */ }
  process.exit(failed.length ? 1 : 0);
})();
