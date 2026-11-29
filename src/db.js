'use strict';
// Persistence layer: Node's built-in SQLite (node:sqlite, Node >= 22.5).
const path = require('path');
const fs = require('fs');
const os = require('os');

process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
const IS_VERCEL = Boolean(process.env.VERCEL);
const BUNDLED_DB = path.join(DATA_DIR, 'app.db');
const DB_PATH = process.env.DB_PATH || (IS_VERCEL ? path.join(os.tmpdir(), 'app.db') : BUNDLED_DB);
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
if (IS_VERCEL && !process.env.DB_PATH && !fs.existsSync(DB_PATH) && fs.existsSync(BUNDLED_DB)) {
  fs.copyFileSync(BUNDLED_DB, DB_PATH);
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT, history_start TEXT, history_end TEXT,
  starts_at TEXT, ends_at TEXT, timezone TEXT, currency TEXT);

CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, version TEXT, effective_at TEXT,
  identified_goal INTEGER, registration_goal INTEGER, visitor_goal INTEGER, budget INTEGER,
  origin TEXT DEFAULT 'source');

CREATE TABLE IF NOT EXISTS owners (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT, origin TEXT DEFAULT 'source');

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, channel TEXT, audience TEXT, objective TEXT,
  owner_id TEXT, created_at TEXT, planned_start TEXT, planned_end TEXT,
  status TEXT DEFAULT 'active', decision TEXT, planned_budget INTEGER, notes TEXT,
  origin TEXT DEFAULT 'source', updated_at TEXT);

CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY, name TEXT, type TEXT, first_seen TEXT, first_touch TEXT, campaign_id TEXT);

CREATE TABLE IF NOT EXISTS interactions (
  id TEXT PRIMARY KEY, person_id TEXT, campaign_id TEXT, occurred_at TEXT, type TEXT);

CREATE TABLE IF NOT EXISTS registrations (
  id TEXT PRIMARY KEY, person_id TEXT, campaign_id TEXT, registered_at TEXT);

CREATE TABLE IF NOT EXISTS reg_history (
  id TEXT PRIMARY KEY, registration_id TEXT, person_id TEXT, effective_at TEXT, status TEXT);

CREATE TABLE IF NOT EXISTS checkins (
  id TEXT PRIMARY KEY, person_id TEXT, registration_id TEXT, campaign_id TEXT,
  occurred_at TEXT, result TEXT, verification TEXT, source TEXT);

CREATE TABLE IF NOT EXISTS marketing (
  id TEXT PRIMARY KEY, campaign_id TEXT, date TEXT, impressions INTEGER, clicks INTEGER,
  reach INTEGER, sessions INTEGER, reg_starts INTEGER, spend INTEGER, platform TEXT,
  note TEXT, origin TEXT DEFAULT 'source', created_at TEXT);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT,
  campaign_id TEXT, owner_id TEXT, due_date TEXT, status TEXT DEFAULT 'todo',
  priority TEXT DEFAULT 'medium', source TEXT DEFAULT 'manual', kpi TEXT,
  created_at TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS action_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL, done INTEGER DEFAULT 0, created_at TEXT);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, action TEXT, detail TEXT);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, role TEXT, content TEXT,
  payload TEXT, at TEXT);

CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, state TEXT, updated_at TEXT);

CREATE INDEX IF NOT EXISTS ix_reg_hist ON reg_history(registration_id, effective_at);
CREATE INDEX IF NOT EXISTS ix_chk_person ON checkins(person_id);
CREATE INDEX IF NOT EXISTS ix_mkt_c ON marketing(campaign_id, date);
`);

function nowIst() {
  return new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 19);
}

function log(actor, action, detail) {
  db.prepare('INSERT INTO activity_log (at, actor, action, detail) VALUES (?,?,?,?)')
    .run(nowIst(), actor, action, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { db, DB_PATH, DATA_DIR, nowIst, log, tx };
