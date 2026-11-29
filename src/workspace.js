'use strict';
// Execution layer: campaigns, owners, tasks, action items and manual marketing entries.
// Every write invalidates the metrics cache so the dashboard and chatbot recompute instantly.
const { db, log, nowIst, tx } = require('./db');
const metrics = require('./metrics');

const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
const PRIORITIES = ['low', 'medium', 'high', 'critical'];
const CAMPAIGN_STATUSES = ['active', 'paused', 'stopped', 'planned'];
const DECISIONS = ['SCALE', 'MAINTAIN', 'FIX', 'CUT', 'LEARN'];
const TASK_SOURCES = ['manual', 'assistant', 'recommendation', 'simulator'];
const LIMITS = { budget: 10_000_000, entrySpend: 1_000_000, entryCount: 100_000_000, items: 50, tasks: 1000, owners: 100, campaigns: 200 };

class ValidationError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
const must = (cond, msg, status) => { if (!cond) throw new ValidationError(msg, status); };
// Round-trip check rejects impossible dates such as 2025-02-31 that `new Date` silently rolls over.
const isDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s && s >= '2000-01-01' && s <= '2100-12-31';
};
const clean = (s, max = 500) => (s === undefined || s === null || typeof s === 'object' ? null : String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max) || null);
const blank = (v) => v === undefined || v === null || v === '';
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9₹]+/g, ' ').trim();
const ownerExists = (id) => typeof id === 'string' && !!db.prepare('SELECT 1 FROM owners WHERE id=?').get(id);

function changed(actor, action, detail) { metrics.invalidate(); log(actor, action, detail); }
function historyWindow() { return db.prepare('SELECT history_start s, history_end e FROM event WHERE id=1').get() || { s: '2000-01-01', e: '2100-12-31' }; }

function money(v, label, { allowNull = true, min = 0, max = LIMITS.budget } = {}) {
  if (blank(v)) { must(allowNull, `${label} is required`); return null; }
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? +v : NaN;
  must(Number.isFinite(n), `${label} must be a number`);
  must(n >= min, `${label} cannot be below ${min}`);
  must(n <= max, `${label} cannot exceed ${max.toLocaleString('en-IN')}`);
  return Math.round(n);
}
function dateOrNull(v, label) { if (blank(v)) return null; must(isDate(v), `${label} must be a valid date (YYYY-MM-DD)`); return v; }

// ---------- owners ----------
function listOwners() { return db.prepare('SELECT * FROM owners ORDER BY name').all(); }
function createOwner(b, actor = 'user') {
  const name = clean(b.name, 80); must(name, 'Owner name is required');
  must(db.prepare('SELECT COUNT(*) n FROM owners').get().n < LIMITS.owners, 'Owner limit reached');
  const clash = db.prepare('SELECT name FROM owners').all().find((o) => norm(o.name) === norm(name));
  must(!clash, `An owner named "${clash && clash.name}" already exists`, 409);
  const max = db.prepare("SELECT MAX(CAST(SUBSTR(id,2) AS INTEGER)) m FROM owners WHERE id GLOB 'T[0-9]*'").get().m || 0;
  const id = 'T' + String(max + 1).padStart(2, '0');
  db.prepare("INSERT INTO owners (id, name, role, origin) VALUES (?,?,?,'user')").run(id, name, clean(b.role, 80));
  changed(actor, 'owner.create', { id, name });
  return db.prepare('SELECT * FROM owners WHERE id=?').get(id);
}

// ---------- campaigns ----------
function getCampaign(id) { return typeof id === 'string' ? db.prepare('SELECT * FROM campaigns WHERE id=?').get(id) : undefined; }
function assertUniqueName(name, exceptId) {
  const key = norm(name);
  const clash = db.prepare('SELECT name FROM campaigns WHERE id<>?').all(exceptId || '').find((c) => norm(c.name) === key);
  must(!clash, `A campaign named "${clash && clash.name}" already exists`, 409);
}
function assertRange(start, end) { must(!start || !end || start <= end, 'Planned start must be on or before planned end'); }
function createCampaign(b, actor = 'user') {
  const name = clean(b.name, 80); must(name, 'Campaign name is required');
  assertUniqueName(name);
  must(db.prepare('SELECT COUNT(*) n FROM campaigns').get().n < LIMITS.campaigns, 'Campaign limit reached');
  must(blank(b.owner_id) || ownerExists(b.owner_id), 'Unknown owner');
  must(blank(b.status) || CAMPAIGN_STATUSES.includes(b.status), 'Invalid status');
  const budget = money(b.planned_budget, 'Planned budget');
  const start = dateOrNull(b.planned_start, 'Planned start'); const end = dateOrNull(b.planned_end, 'Planned end');
  assertRange(start, end);
  const id = tx(() => {
    const max = db.prepare("SELECT MAX(CAST(SUBSTR(id,2) AS INTEGER)) m FROM campaigns WHERE id GLOB 'C[0-9]*'").get().m || 0;
    const cid = 'C' + String(max + 1).padStart(2, '0');
    db.prepare(`INSERT INTO campaigns (id, name, channel, audience, objective, owner_id, created_at, planned_start, planned_end, status, planned_budget, notes, origin, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'user',?)`).run(cid, name, clean(b.channel, 40), clean(b.audience), clean(b.objective), b.owner_id || null, nowIst(),
      start, end, b.status || 'planned', budget, clean(b.notes, 2000), nowIst());
    return cid;
  });
  changed(actor, 'campaign.create', { id, name });
  return getCampaign(id);
}
function updateCampaign(id, b, actor = 'user') {
  const c = getCampaign(id); must(c, 'Campaign not found', 404);
  const f = {};
  if (b.name !== undefined) { f.name = clean(b.name, 80); must(f.name, 'Name cannot be empty'); assertUniqueName(f.name, id); }
  for (const k of ['channel', 'audience', 'objective']) if (b[k] !== undefined) f[k] = clean(b[k], k === 'channel' ? 40 : 500);
  if (b.notes !== undefined) f.notes = clean(b.notes, 2000);
  if (b.owner_id !== undefined) { must(blank(b.owner_id) || ownerExists(b.owner_id), 'Unknown owner'); f.owner_id = b.owner_id || null; }
  if (b.status !== undefined) { must(CAMPAIGN_STATUSES.includes(b.status), 'Invalid status'); f.status = b.status; }
  if (b.decision !== undefined) { must(blank(b.decision) || DECISIONS.includes(b.decision), 'Invalid decision'); f.decision = b.decision || null; }
  // An override would hide the STOPPED state, so stopping a campaign clears it.
  if ((f.status || c.status) === 'stopped' && (f.decision || (f.decision === undefined && c.decision))) f.decision = null;
  if (b.planned_budget !== undefined) f.planned_budget = money(b.planned_budget, 'Planned budget');
  for (const k of ['planned_start', 'planned_end']) if (b[k] !== undefined) f[k] = dateOrNull(b[k], k === 'planned_start' ? 'Planned start' : 'Planned end');
  assertRange(f.planned_start !== undefined ? f.planned_start : (c.planned_start || '').slice(0, 10), f.planned_end !== undefined ? f.planned_end : (c.planned_end || '').slice(0, 10));
  const diff = Object.keys(f).filter((k) => f[k] !== c[k]);
  if (!diff.length) return c;
  const upd = Object.fromEntries(diff.map((k) => [k, f[k]]));
  upd.updated_at = nowIst();
  const cols = Object.keys(upd);
  db.prepare(`UPDATE campaigns SET ${cols.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...cols.map((k) => upd[k]), id);
  changed(actor, 'campaign.update', { id, ...upd });
  return getCampaign(id);
}
function deleteCampaign(id, actor = 'user') {
  const c = getCampaign(id); must(c, 'Campaign not found', 404);
  must(c.origin === 'user', 'Source campaigns carry historical data and cannot be deleted — set status to "stopped" instead.');
  tx(() => { db.prepare('DELETE FROM marketing WHERE campaign_id=?').run(id); db.prepare('UPDATE tasks SET campaign_id=NULL, updated_at=? WHERE campaign_id=?').run(nowIst(), id); db.prepare('DELETE FROM campaigns WHERE id=?').run(id); });
  changed(actor, 'campaign.delete', { id, name: c.name });
}

// ---------- marketing entries (manual spend / activity) ----------
function listEntries(campaignId) {
  return campaignId
    ? db.prepare('SELECT * FROM marketing WHERE campaign_id=? ORDER BY date DESC, id DESC').all(campaignId)
    : db.prepare("SELECT * FROM marketing WHERE origin='user' ORDER BY date DESC, id DESC").all();
}
function addEntry(b, actor = 'user') {
  must(getCampaign(b.campaign_id), 'Unknown campaign', 404);
  must(isDate(b.date), 'Date must be a valid YYYY-MM-DD date');
  const w = historyWindow();
  must(b.date >= w.s && b.date <= w.e, `Date must be within the data window ${w.s} → ${w.e}`);
  const v = {};
  for (const k of ['impressions', 'clicks', 'reach', 'sessions', 'reg_starts']) v[k] = money(b[k], k.replace('_', ' '), { min: 0, max: LIMITS.entryCount }) || 0;
  v.spend = money(b.spend, 'Spend', { min: -LIMITS.entrySpend, max: LIMITS.entrySpend }) || 0;
  must(v.clicks <= v.impressions || v.impressions === 0, 'Clicks cannot exceed impressions');
  must(Object.values(v).some((x) => x !== 0), 'Entry is empty — enter spend or at least one activity count');
  if (v.spend < 0) {
    const net = db.prepare('SELECT COALESCE(SUM(spend),0) s FROM marketing WHERE campaign_id=?').get(b.campaign_id).s;
    must(net + v.spend >= 0, `Credit of ₹${-v.spend} would make the campaign's net spend negative (current net ₹${net})`);
  }
  const id = `MAN-${b.campaign_id}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  db.prepare(`INSERT INTO marketing (id, campaign_id, date, impressions, clicks, reach, sessions, reg_starts, spend, platform, note, origin, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'user',?)`).run(id, b.campaign_id, b.date, v.impressions, v.clicks, v.reach, v.sessions, v.reg_starts, v.spend,
    v.spend < 0 ? 'manual ledger credit' : 'manual entry', clean(b.note, 300), nowIst());
  changed(actor, 'marketing.add', { id, campaign_id: b.campaign_id, date: b.date, spend: v.spend });
  return db.prepare('SELECT * FROM marketing WHERE id=?').get(id);
}
function deleteEntry(id, actor = 'user') {
  const e = db.prepare('SELECT * FROM marketing WHERE id=?').get(String(id)); must(e, 'Entry not found', 404);
  must(e.origin === 'user', 'Only manual entries can be deleted (source rows are the audit trail; add a correcting entry instead).');
  const net = db.prepare('SELECT COALESCE(SUM(spend),0) s FROM marketing WHERE campaign_id=?').get(e.campaign_id).s;
  must(net - e.spend >= 0, 'Deleting this entry would make the campaign\'s net spend negative — delete the related credit first.');
  db.prepare('DELETE FROM marketing WHERE id=?').run(e.id);
  changed(actor, 'marketing.delete', { id: e.id, campaign_id: e.campaign_id, spend: e.spend });
}

// ---------- tasks ----------
const TASK_SQL = `SELECT t.*, c.name campaign_name, o.name owner_name,
  (SELECT COUNT(*) FROM action_items a WHERE a.task_id=t.id) items_total,
  (SELECT COUNT(*) FROM action_items a WHERE a.task_id=t.id AND a.done=1) items_done
  FROM tasks t LEFT JOIN campaigns c ON c.id=t.campaign_id LEFT JOIN owners o ON o.id=t.owner_id`;
function decorate(rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const items = db.prepare(`SELECT * FROM action_items WHERE task_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
  const today = nowIst().slice(0, 10);
  for (const r of rows) { r.action_items = items.filter((i) => i.task_id === r.id); r.overdue = !!(r.due_date && r.due_date < today && r.status !== 'done'); }
  return rows;
}
function listTasks(q = {}) {
  const where = []; const args = [];
  if (q.status) { where.push('t.status=?'); args.push(String(q.status)); }
  if (q.campaign_id) { where.push('t.campaign_id=?'); args.push(String(q.campaign_id)); }
  if (q.owner_id) { where.push('t.owner_id=?'); args.push(String(q.owner_id)); }
  return decorate(db.prepare(`${TASK_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CASE t.status WHEN 'done' THEN 1 ELSE 0 END, t.due_date IS NULL, t.due_date, t.id`).all(...args));
}
function getTask(id) {
  if (!Number.isInteger(+id) || +id <= 0) return null;
  const r = db.prepare(`${TASK_SQL} WHERE t.id=?`).get(+id);
  return r ? decorate([r])[0] : null;
}
function validateTask(b, partial) {
  if (!partial || b.title !== undefined) must(clean(b.title, 200), 'Task title is required');
  if (b.status !== undefined) must(TASK_STATUSES.includes(b.status), `Status must be one of ${TASK_STATUSES.join(', ')}`);
  if (b.priority !== undefined) must(PRIORITIES.includes(b.priority), `Priority must be one of ${PRIORITIES.join(', ')}`);
  if (!blank(b.campaign_id)) must(getCampaign(b.campaign_id), 'Unknown campaign');
  if (!blank(b.owner_id)) must(ownerExists(b.owner_id), 'Unknown owner');
  if (!blank(b.due_date)) must(isDate(b.due_date), 'Due date must be a valid YYYY-MM-DD date');
  if (b.source !== undefined) must(TASK_SOURCES.includes(b.source), `Source must be one of ${TASK_SOURCES.join(', ')}`);
  if (b.action_items !== undefined) must(Array.isArray(b.action_items) && b.action_items.length <= LIMITS.items, `action_items must be a list of at most ${LIMITS.items}`);
}
// An open task with the same normalised title and campaign is treated as the same piece of work.
function findDuplicate(title, campaignId) {
  const key = norm(title);
  return db.prepare("SELECT id, title, campaign_id FROM tasks WHERE status <> 'done' AND COALESCE(campaign_id,'') = ?").all(campaignId || '')
    .find((t) => norm(t.title) === key) || null;
}
function insertTask(b, actor, now) {
  let ownerId = b.owner_id || null;
  if (!ownerId && b.campaign_id) ownerId = (getCampaign(b.campaign_id) || {}).owner_id || null;
  const r = db.prepare(`INSERT INTO tasks (title, description, campaign_id, owner_id, due_date, status, priority, source, kpi, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(clean(b.title, 200), clean(b.description, 2000), b.campaign_id || null, ownerId, b.due_date || null,
    b.status || 'todo', b.priority || 'medium', b.source || (actor === 'assistant' ? 'assistant' : 'manual'), clean(b.kpi, 300), now, now);
  const tid = Number(r.lastInsertRowid);
  const seen = new Set();
  for (const text of (b.action_items || []).map((x) => clean(x && typeof x === 'object' ? x.text : x, 300)).filter(Boolean)) {
    if (seen.has(norm(text))) continue; seen.add(norm(text));
    db.prepare('INSERT INTO action_items (task_id, text, done, created_at) VALUES (?,?,0,?)').run(tid, text, now);
  }
  return tid;
}
// Creates one task. With {dedupe:true} an identical open task is returned instead of a copy
// (used by recommendations/assistant); manual creation gets a 409 so the user can decide.
function createTask(b, actor = 'user', { dedupe = false } = {}) {
  return createTasks([b], actor, { dedupe })[0];
}
function createTasks(list, actor = 'user', { dedupe = false } = {}) {
  must(Array.isArray(list) && list.length && list.length <= 20, 'Provide between 1 and 20 tasks');
  list.forEach((b) => validateTask(b, false));
  must(db.prepare('SELECT COUNT(*) n FROM tasks').get().n + list.length <= LIMITS.tasks, 'Task limit reached — delete finished tasks first');
  const now = nowIst();
  const results = tx(() => list.map((b) => {
    const dup = findDuplicate(b.title, b.campaign_id || null);
    if (dup) {
      must(dedupe, `An open task with this title already exists (#${dup.id}) for this campaign`, 409);
      return { id: dup.id, existing: true };
    }
    return { id: insertTask(b, actor, now), existing: false };
  }));
  const created = results.filter((r) => !r.existing);
  if (created.length) changed(actor, created.length > 1 ? 'task.create_bulk' : 'task.create', created.length > 1 ? { ids: created.map((r) => r.id) } : { id: created[0].id, title: clean(list[0].title, 200) });
  return results.map((r) => ({ ...getTask(r.id), existing: r.existing }));
}
function updateTask(id, b, actor = 'user') {
  const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(id); must(t, `Task #${id} not found`, 404);
  validateTask({ ...b, source: undefined, action_items: undefined }, true);
  const f = {};
  for (const k of ['title', 'description', 'kpi']) if (b[k] !== undefined) f[k] = clean(b[k], k === 'title' ? 200 : k === 'kpi' ? 300 : 2000);
  for (const k of ['status', 'priority']) if (b[k] !== undefined) f[k] = b[k];
  for (const k of ['campaign_id', 'owner_id', 'due_date']) if (b[k] !== undefined) f[k] = b[k] || null;
  const reopening = t.status === 'done' && f.status !== undefined && f.status !== 'done';
  if (f.title !== undefined || f.campaign_id !== undefined || reopening) {
    const status = f.status || t.status;
    if (status !== 'done') {
      const dup = findDuplicate(f.title ?? t.title, f.campaign_id !== undefined ? f.campaign_id : t.campaign_id);
      must(!dup || dup.id === t.id, `Another open task with this title already exists (#${dup && dup.id})`, 409);
    }
  }
  const diff = Object.keys(f).filter((k) => f[k] !== t[k]);
  if (!diff.length) return getTask(id);
  const upd = Object.fromEntries(diff.map((k) => [k, f[k]]));
  upd.updated_at = nowIst();
  const cols = Object.keys(upd);
  db.prepare(`UPDATE tasks SET ${cols.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...cols.map((k) => upd[k]), id);
  changed(actor, 'task.update', { id, ...upd });
  return getTask(id);
}
function deleteTask(id, actor = 'user') {
  const t = db.prepare('SELECT id, title FROM tasks WHERE id=?').get(id); must(t, 'Task not found', 404);
  tx(() => { db.prepare('DELETE FROM action_items WHERE task_id=?').run(id); db.prepare('DELETE FROM tasks WHERE id=?').run(id); });
  changed(actor, 'task.delete', { id, title: t.title });
}
function touchTask(taskId) { db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(nowIst(), taskId); }
function addItem(taskId, text, actor = 'user') {
  must(db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId), 'Task not found', 404);
  const t = clean(text, 300); must(t, 'Action item text is required');
  must(db.prepare('SELECT COUNT(*) n FROM action_items WHERE task_id=?').get(taskId).n < LIMITS.items, `A task can have at most ${LIMITS.items} action items`);
  const r = db.prepare('INSERT INTO action_items (task_id, text, done, created_at) VALUES (?,?,0,?)').run(taskId, t, nowIst());
  touchTask(taskId);
  changed(actor, 'item.add', { task_id: taskId, text: t });
  return { ...getTask(taskId), new_item_id: Number(r.lastInsertRowid) };
}
function updateItem(id, b, actor = 'user') {
  const it = db.prepare('SELECT * FROM action_items WHERE id=?').get(id); must(it, 'Action item not found', 404);
  const f = {};
  if (b.text !== undefined) { f.text = clean(b.text, 300); must(f.text, 'Text required'); }
  if (b.done !== undefined) { must(typeof b.done === 'boolean' || b.done === 0 || b.done === 1, 'done must be true/false'); f.done = b.done ? 1 : 0; }
  must(Object.keys(f).length, 'Nothing to update');
  const cols = Object.keys(f);
  db.prepare(`UPDATE action_items SET ${cols.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...cols.map((k) => f[k]), id);
  touchTask(it.task_id);
  changed(actor, 'item.update', { id, task_id: it.task_id, ...f });
  return getTask(it.task_id);
}
function deleteItem(id, actor = 'user') {
  const it = db.prepare('SELECT * FROM action_items WHERE id=?').get(id); must(it, 'Action item not found', 404);
  db.prepare('DELETE FROM action_items WHERE id=?').run(id);
  touchTask(it.task_id);
  changed(actor, 'item.delete', { id, task_id: it.task_id });
  return getTask(it.task_id);
}

function taskSummary() {
  const tasks = listTasks();
  const by = (k) => tasks.reduce((a, t) => ((a[t[k] || 'none'] = (a[t[k] || 'none'] || 0) + 1), a), {});
  return { total: tasks.length, by_status: by('status'), overdue: tasks.filter((t) => t.overdue).length, open: tasks.filter((t) => t.status !== 'done').length };
}

function activity(limit = 50) { return db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, Math.floor(+limit) || 50))); }

function exportTasksWorkspace() {
  return {
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    action_items: db.prepare('SELECT * FROM action_items ORDER BY id').all(),
  };
}

function importTasksWorkspace(b) {
  must(b && Array.isArray(b.tasks) && Array.isArray(b.action_items), 'tasks[] and action_items[] required');
  must(b.tasks.length <= LIMITS.tasks, 'Too many tasks');
  tx(() => {
    db.exec('DELETE FROM action_items; DELETE FROM tasks;');
    const insT = db.prepare(`INSERT INTO tasks (id, title, description, campaign_id, owner_id, due_date, status, priority, source, kpi, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    let maxTaskId = 0;
    for (const t of b.tasks) {
      const id = Number(t.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (id > maxTaskId) maxTaskId = id;
      const status = TASK_STATUSES.includes(t.status) ? t.status : 'todo';
      const priority = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
      const source = TASK_SOURCES.includes(t.source) ? t.source : 'manual';
      insT.run(id, clean(t.title, 200) || 'Untitled task', clean(t.description, 4000), t.campaign_id || null, t.owner_id || null, t.due_date || null, status, priority, source, clean(t.kpi, 300), t.created_at || nowIst(), t.updated_at || nowIst());
    }
    const insI = db.prepare('INSERT INTO action_items (id, task_id, text, done, created_at) VALUES (?,?,?,?,?)');
    let maxItemId = 0;
    for (const a of b.action_items) {
      const id = Number(a.id);
      const taskId = Number(a.task_id);
      if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(taskId) || taskId <= 0) continue;
      if (id > maxItemId) maxItemId = id;
      insI.run(id, taskId, clean(a.text, 300) || 'Item', a.done ? 1 : 0, a.created_at || nowIst());
    }
    db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('tasks','action_items')").run();
    if (maxTaskId) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('tasks', ?)").run(maxTaskId);
    if (maxItemId) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('action_items', ?)").run(maxItemId);
  });
  metrics.invalidate();
}

module.exports = {
  TASK_STATUSES, PRIORITIES, CAMPAIGN_STATUSES, DECISIONS, TASK_SOURCES, ValidationError, isDate,
  listOwners, createOwner, getCampaign, createCampaign, updateCampaign, deleteCampaign,
  listEntries, addEntry, deleteEntry, listTasks, getTask, createTask, createTasks, updateTask, deleteTask,
  addItem, updateItem, deleteItem, taskSummary, activity, findDuplicate,
  exportTasksWorkspace, importTasksWorkspace,
};
