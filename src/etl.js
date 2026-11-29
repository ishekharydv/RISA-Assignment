'use strict';
// Imports the source workbook into SQLite, applying the dataset's documented rules:
// - exact duplicate source IDs (import retries) are collapsed;
// - timestamps are stored as IST wall-clock ISO text (the workbook stores IST serials);
// - nothing is filtered at import time: eligibility (external, admitted+verified, snapshots)
//   is applied in the metrics layer so it can be audited and explained.
const path = require('path');
const XLSX = require('xlsx');
const { db, log, tx, nowIst } = require('./db');

const SOURCE = process.env.SOURCE_XLSX || path.join(__dirname, '..', 'data', 'source', 'Attendee Dataset.xlsx');

function serialToIso(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') return v.replace(/\+05:30$/, '').replace(' ', 'T').slice(0, 19);
  const ms = Math.round((v - 25569) * 86400000);
  return new Date(ms).toISOString().slice(0, 19);
}
const dateOnly = (v) => (serialToIso(v) || '').slice(0, 10) || null;

function readSheet(wb, name) {
  const ws = wb.Sheets[name];
  if (!ws) throw new Error(`Sheet "${name}" not found in ${SOURCE}`);
  return XLSX.utils.sheet_to_json(ws, { raw: true, defval: null });
}

function dedupe(rows, key) {
  const seen = new Set(); const out = []; let dups = 0;
  for (const r of rows) {
    if (seen.has(r[key])) { dups++; continue; }
    seen.add(r[key]); out.push(r);
  }
  return { rows: out, dups };
}

const OWNER_ROLES = {
  T03: 'Campus & partnerships lead', T04: 'Performance marketing lead',
  T05: 'Creator & community lead', T06: 'Referral programme lead',
};

function importWorkbook({ keepWorkspace = true } = {}) {
  const wb = XLSX.readFile(SOURCE);
  const report = {};
  tx(() => {
    for (const t of ['event', 'targets', 'people', 'interactions', 'registrations', 'reg_history', 'checkins']) db.exec(`DELETE FROM ${t}`);
    db.exec("DELETE FROM marketing WHERE origin = 'source'");
    db.exec("DELETE FROM campaigns WHERE origin = 'source'");
    db.exec("DELETE FROM owners WHERE origin = 'source'");
    if (!keepWorkspace) {
      for (const t of ['action_items', 'tasks', 'chat_messages', 'conversations', 'activity_log']) db.exec(`DELETE FROM ${t}`);
      db.exec('DELETE FROM marketing; DELETE FROM campaigns; DELETE FROM owners; DELETE FROM sqlite_sequence');
    }

    const ev = readSheet(wb, 'Event')[0];
    db.prepare('INSERT INTO event VALUES (1,?,?,?,?,?,?,?)').run(ev.event_name, dateOnly(ev.history_start), dateOnly(ev.history_end),
      serialToIso(ev.event_starts_at), serialToIso(ev.event_ends_at), ev.timezone, ev.currency);

    const ins = db.prepare('INSERT INTO targets (version, effective_at, identified_goal, registration_goal, visitor_goal, budget) VALUES (?,?,?,?,?,?)');
    for (const t of readSheet(wb, 'Targets')) ins.run(t.target_version, serialToIso(t.effective_at), t.identified_external_people_goal, t.registration_goal, t.unique_external_visitors_goal, t.marketing_budget_inr);

    const camps = readSheet(wb, 'Campaigns');
    const insO = db.prepare('INSERT OR IGNORE INTO owners (id, name, role) VALUES (?,?,?)');
    const insC = db.prepare(`INSERT OR REPLACE INTO campaigns (id, name, channel, audience, objective, owner_id, created_at, planned_start, planned_end, status, decision, planned_budget, notes, origin, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,COALESCE((SELECT status FROM campaigns WHERE id=?),'active'),NULL,NULL,NULL,'source',?)`);
    for (const c of camps) {
      insO.run(c.owner_id, c.owner_name, OWNER_ROLES[c.owner_id] || null);
      insC.run(c.campaign_id, c.campaign_name, c.channel, c.target_audience, c.objective, c.owner_id,
        serialToIso(c.created_at), serialToIso(c.planned_start_at), serialToIso(c.planned_end_at), c.campaign_id, nowIst());
    }

    const people = dedupe(readSheet(wb, 'People'), 'person_id');
    const insP = db.prepare('INSERT INTO people VALUES (?,?,?,?,?,?)');
    for (const p of people.rows) insP.run(p.person_id, p.person_name, p.person_type, serialToIso(p.first_seen_at), p.first_touch_source, p.first_campaign_id);
    report.people = { rows: people.rows.length, duplicates: people.dups };

    const ie = dedupe(readSheet(wb, 'Interest and Engagement'), 'interaction_id');
    const insI = db.prepare('INSERT INTO interactions VALUES (?,?,?,?,?)');
    for (const r of ie.rows) insI.run(r.interaction_id, r.person_id, r.campaign_id, serialToIso(r.occurred_at), r.event_type);
    report.interactions = { rows: ie.rows.length, duplicates: ie.dups };

    const regs = dedupe(readSheet(wb, 'Registrations'), 'registration_id');
    const insR = db.prepare('INSERT INTO registrations VALUES (?,?,?,?)');
    for (const r of regs.rows) insR.run(r.registration_id, r.person_id, r.campaign_id, serialToIso(r.registered_at));
    report.registrations = { rows: regs.rows.length, duplicates: regs.dups };

    const rh = dedupe(readSheet(wb, 'Registration History'), 'history_id');
    const insH = db.prepare('INSERT INTO reg_history VALUES (?,?,?,?,?)');
    for (const r of rh.rows) insH.run(r.history_id, r.registration_id, r.person_id, serialToIso(r.effective_at), r.status);
    report.registration_history = { rows: rh.rows.length, duplicates: rh.dups };

    const ci = dedupe(readSheet(wb, 'Check-ins'), 'event_id');
    const insK = db.prepare('INSERT INTO checkins VALUES (?,?,?,?,?,?,?,?)');
    for (const r of ci.rows) insK.run(r.event_id, r.person_id, r.registration_id, r.campaign_id, serialToIso(r.occurred_at), r.result, r.verification, r.source);
    report.checkins = { rows: ci.rows.length, duplicates: ci.dups };

    const dm = dedupe(readSheet(wb, 'Daily Marketing'), 'activity_id');
    const insM = db.prepare(`INSERT OR REPLACE INTO marketing (id, campaign_id, date, impressions, clicks, reach, sessions, reg_starts, spend, platform, origin, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'source',?)`);
    for (const r of dm.rows) insM.run(r.activity_id, r.campaign_id, dateOnly(r.activity_date), r.impressions || 0, r.clicks || 0,
      r.reported_reach || 0, r.landing_page_sessions || 0, r.registration_starts || 0, r.marketing_spend_inr || 0, r.platform, nowIst());
    report.daily_marketing = { rows: dm.rows.length, duplicates: dm.dups };

    db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('imported_at', nowIst());
    db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('import_report', JSON.stringify(report));
  });
  log('system', 'import', report);
  return report;
}

function isImported() {
  const r = db.prepare("SELECT value FROM meta WHERE key='imported_at'").get();
  return !!r;
}

module.exports = { importWorkbook, isImported, SOURCE };

if (require.main === module) {
  const reset = process.argv.includes('--reset');
  console.log(JSON.stringify(importWorkbook({ keepWorkspace: !reset }), null, 2));
}
