'use strict';
// Metrics engine. Every number on the dashboard and every chatbot answer comes from compute().
// Rules (from the dataset "Read me"):
//  * A selected date = end of that day in Asia/Kolkata; nothing after it is visible (no leakage).
//  * Registration status = latest Registration History version at/before the cutoff.
//  * Only person_type = 'external' counts toward targets (internal/staff/test excluded).
//  * A visitor = a distinct external person with result='admitted' AND verification='verified'.
//  * Spend = net posted INR (credits are negative) on posting date, up to the cutoff.
//  * Campaign attribution = the person's first-touch campaign (registration and check-in
//    campaign were verified to always match it). Walk-ins have no campaign.
const { db } = require('./db');

let version = 0;
let cache = null;
const resultCache = new Map();
function invalidate() { version++; cache = null; resultCache.clear(); }

const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const div = (a, b) => (b ? a / b : null);
const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const r3 = (x) => (x === null || x === undefined ? null : Math.round(x * 1000) / 1000);

function load() {
  if (cache) return cache;
  const all = (sql) => db.prepare(sql).all();
  const event = db.prepare('SELECT * FROM event WHERE id=1').get();
  const data = {
    event,
    targets: all('SELECT * FROM targets ORDER BY effective_at, id'),
    owners: all('SELECT * FROM owners ORDER BY id'),
    campaigns: all('SELECT * FROM campaigns ORDER BY id'),
    people: all('SELECT * FROM people'),
    registrations: all('SELECT * FROM registrations'),
    history: all('SELECT * FROM reg_history ORDER BY registration_id, effective_at, id'),
    checkins: all('SELECT * FROM checkins ORDER BY occurred_at, id'),
    interactions: all('SELECT * FROM interactions'),
    marketing: all('SELECT * FROM marketing ORDER BY date, id'),
    tasks: all('SELECT * FROM tasks'),
  };
  data.personById = new Map(data.people.map((p) => [p.id, p]));
  data.histByReg = new Map();
  for (const h of data.history) {
    if (!data.histByReg.has(h.registration_id)) data.histByReg.set(h.registration_id, []);
    data.histByReg.get(h.registration_id).push(h);
  }
  data.ownerName = (id) => (data.owners.find((o) => o.id === id) || {}).name || id || '—';
  data.campaignName = (id) => (data.campaigns.find((c) => c.id === id) || {}).name || id || 'Walk-in / unattributed';
  cache = data;
  return data;
}

function defaultAsOf() {
  const ev = load().event;
  return ev ? ev.history_end : new Date().toISOString().slice(0, 10);
}

function statusAt(hist, cutoff) {
  let s = null;
  for (const h of hist) { if (h.effective_at <= cutoff) s = h.status; else break; }
  return s;
}

function activeTarget(targets, cutoff) {
  let t = null;
  for (const x of targets) if (x.effective_at <= cutoff) t = x;
  return t || targets[0] || null;
}

function compute(asOf, opts = {}) {
  const d = load();
  if (!d.event) return { empty: true };
  asOf = asOf || defaultAsOf();
  if (asOf < d.event.history_start) asOf = d.event.history_start;
  if (asOf > d.event.history_end) asOf = d.event.history_end;
  const key = `${version}|${asOf}`;
  if (resultCache.has(key)) return resultCache.get(key);

  const ev = d.event;
  const cutoff = `${asOf}T23:59:59`;
  const eventDay1 = ev.starts_at.slice(0, 10);
  const eventDay2 = ev.ends_at.slice(0, 10);
  const phase = asOf < eventDay1 ? 'pre-event' : asOf <= eventDay2 ? 'event' : 'post-event';
  const target = activeTarget(d.targets, cutoff);

  const isExt = (pid) => (d.personById.get(pid) || {}).type === 'external';
  const campOf = (pid) => (d.personById.get(pid) || {}).campaign_id || null;

  // ---------- identified people ----------
  const extPeople = d.people.filter((p) => p.type === 'external' && p.first_seen <= cutoff);
  const excludedPeople = d.people.filter((p) => p.type !== 'external' && p.first_seen <= cutoff);
  const walkIns = extPeople.filter((p) => p.first_touch === 'walk_in');

  // ---------- registrations + status snapshot ----------
  const regs = d.registrations.filter((r) => r.registered_at <= cutoff && isExt(r.person_id));
  const statusCount = { interested: 0, confirmed: 0, waitlisted: 0, cancelled: 0 };
  const regStatus = new Map();
  for (const r of regs) {
    const s = statusAt(d.histByReg.get(r.id) || [], cutoff) || 'interested';
    regStatus.set(r.id, s);
    statusCount[s] = (statusCount[s] || 0) + 1;
  }
  const registrants = new Set(regs.map((r) => r.person_id));

  // ---------- check-ins ----------
  const chk = d.checkins.filter((c) => c.occurred_at <= cutoff);
  const extChk = chk.filter((c) => isExt(c.person_id));
  const admitted = extChk.filter((c) => c.result === 'admitted' && c.verification === 'verified');
  const visitors = new Set(admitted.map((c) => c.person_id));
  const visitorDays = new Map();
  for (const c of admitted) {
    const day = c.occurred_at.slice(0, 10);
    if (!visitorDays.has(day)) visitorDays.set(day, new Set());
    visitorDays.get(day).add(c.person_id);
  }
  const hourly = {};
  for (const c of admitted) { const h = c.occurred_at.slice(0, 13); hourly[h] = (hourly[h] || 0) + 1; }
  const peak = Object.entries(hourly).sort((a, b) => b[1] - a[1])[0] || null;
  const deniedPeople = new Set(extChk.filter((c) => c.result === 'denied').map((c) => c.person_id));
  const pendingPeople = new Set(extChk.filter((c) => c.result === 'pending' || c.verification !== 'verified').map((c) => c.person_id));
  const deniedNeverAdmitted = [...deniedPeople].filter((p) => !visitors.has(p)).length;
  const pendingNeverAdmitted = [...pendingPeople].filter((p) => !visitors.has(p)).length;
  const manualOnly = (() => {
    const by = new Map();
    for (const c of admitted) { if (!by.has(c.person_id)) by.set(c.person_id, new Set()); by.get(c.person_id).add(c.source); }
    return [...by.values()].filter((s) => s.size === 1 && s.has('manual')).length;
  })();
  const bothDays = (() => {
    const days = [...visitorDays.values()];
    if (days.length < 2) return 0;
    let n = 0; for (const p of days[0]) if (days[1].has(p)) n++; return n;
  })();
  const walkInVisitors = [...visitors].filter((p) => !registrants.has(p)).length;
  const registrantVisitors = visitors.size - walkInVisitors;
  const excludedAdmissions = chk.filter((c) => !isExt(c.person_id) && c.result === 'admitted').length;

  // ---------- marketing ----------
  const mkt = d.marketing.filter((m) => m.date <= asOf);
  const sum = (arr, f) => arr.reduce((a, x) => a + (x[f] || 0), 0);
  const spend = sum(mkt, 'spend');
  const credits = mkt.filter((m) => m.spend < 0);

  // ---------- interactions ----------
  const inter = d.interactions.filter((i) => i.occurred_at <= cutoff && isExt(i.person_id));
  const interByType = {};
  const personsByType = {};
  for (const i of inter) {
    interByType[i.type] = (interByType[i.type] || 0) + 1;
    (personsByType[i.type] = personsByType[i.type] || new Set()).add(i.person_id);
  }

  // ---------- per-campaign ----------
  const optOutPeople = personsByType.opted_out || new Set();
  const campaigns = d.campaigns.map((c) => {
    const m = mkt.filter((x) => x.campaign_id === c.id);
    const ppl = extPeople.filter((p) => p.campaign_id === c.id);
    const rg = regs.filter((r) => r.campaign_id === c.id);
    const st = { interested: 0, confirmed: 0, waitlisted: 0, cancelled: 0 };
    for (const r of rg) st[regStatus.get(r.id)]++;
    const vis = [...visitors].filter((p) => campOf(p) === c.id).length;
    const sp = sum(m, 'spend');
    const last14 = m.filter((x) => x.date > addDays(asOf, -14));
    const rg14 = rg.filter((r) => r.registered_at.slice(0, 10) > addDays(asOf, -14)).length;
    const sp14 = sum(last14, 'spend');
    const opt = ppl.filter((p) => optOutPeople.has(p.id)).length;
    const openTasks = d.tasks.filter((t) => t.campaign_id === c.id && t.status !== 'done').length;
    return {
      id: c.id, name: c.name, channel: c.channel, owner_id: c.owner_id, owner: d.ownerName(c.owner_id),
      status: c.status, decision_override: c.decision, planned_budget: c.planned_budget, notes: c.notes,
      audience: c.audience, objective: c.objective, planned_start: c.planned_start, planned_end: c.planned_end, origin: c.origin,
      spend: sp, impressions: sum(m, 'impressions'), clicks: sum(m, 'clicks'), reach: sum(m, 'reach'),
      sessions: sum(m, 'sessions'), reg_starts: sum(m, 'reg_starts'), manual_entries: m.filter((x) => x.origin !== 'source').length,
      identified: ppl.length, registrations: rg.length, ...st, visitors: vis, opt_outs: opt,
      ctr: r3(div(sum(m, 'clicks'), sum(m, 'impressions'))),
      reg_rate: r3(div(rg.length, ppl.length)), show_rate: r3(div(vis, rg.length)),
      confirm_rate: r3(div(st.confirmed, rg.length)), cancel_rate: r3(div(st.cancelled, rg.length)),
      opt_out_rate: r3(div(opt, ppl.length)),
      cpi: r1(div(sp, ppl.length)), cpr: r1(div(sp, rg.length)), cpv: r1(div(sp, vis)),
      last14_spend: sp14, last14_regs: rg14, last14_cpr: r1(div(sp14, rg14)), open_tasks: openTasks,
    };
  });

  const attributedVisitors = campaigns.reduce((a, c) => a + c.visitors, 0);
  const attributedRegs = campaigns.reduce((a, c) => a + c.registrations, 0);
  const attributedIdentified = campaigns.reduce((a, c) => a + c.identified, 0);
  const blended = {
    cpv: r1(div(spend, attributedVisitors)), cpr: r1(div(spend, attributedRegs)), cpi: r1(div(spend, attributedIdentified)),
    reg_rate: r3(div(attributedRegs, attributedIdentified)), show_rate: r3(div(registrantVisitors, regs.length)),
    opt_out_rate: r3(div(campaigns.reduce((a, c) => a + c.opt_outs, 0), attributedIdentified)),
  };

  // ---------- decision engine (scale / maintain / fix / cut) ----------
  const MIN_REGS = 30;
  const outcomeBased = phase !== 'pre-event' && attributedVisitors > 0;
  for (const c of campaigns) {
    const reasons = [];
    let decision = 'MAINTAIN';
    // No outcomes yet means unknown cost, not zero cost.
    const own = outcomeBased ? c.cpv : c.cpr; const base = outcomeBased ? blended.cpv : blended.cpr;
    const costIdx = own === null || own === undefined ? null : div(own, base);
    c.cost_index = r3(costIdx);
    const qual = outcomeBased ? c.show_rate : c.confirm_rate;
    const qualBase = outcomeBased ? blended.show_rate : r3(div(statusCount.confirmed, regs.length));
    const costLabel = outcomeBased ? 'cost per verified visitor' : 'cost per registration';
    if (c.status === 'stopped') { decision = 'STOPPED'; reasons.push('Campaign marked stopped by the team.'); }
    else if (c.registrations < MIN_REGS || c.spend <= 0 && c.registrations < MIN_REGS) { decision = 'LEARN'; reasons.push(`Only ${c.registrations} registrations — below the ${MIN_REGS}-registration evidence threshold.`); }
    else if (costIdx !== null && (costIdx >= 1.75 || (costIdx >= 1.4 && c.opt_out_rate > 1.5 * blended.opt_out_rate))) {
      decision = 'CUT';
      reasons.push(`${costLabel} ₹${Math.round(outcomeBased ? c.cpv : c.cpr)} is ${costIdx.toFixed(2)}× the blended ₹${Math.round(outcomeBased ? blended.cpv : blended.cpr)}.`);
      if (c.opt_out_rate > 1.5 * blended.opt_out_rate) reasons.push(`Opt-out rate ${(c.opt_out_rate * 100).toFixed(1)}% vs ${(blended.opt_out_rate * 100).toFixed(1)}% average — audience mismatch.`);
    } else if (costIdx !== null && costIdx <= 0.85 && (qual === null || qual >= qualBase - 0.02)) {
      decision = 'SCALE';
      reasons.push(`${costLabel} ₹${Math.round(outcomeBased ? c.cpv : c.cpr)} is ${costIdx.toFixed(2)}× blended and ${outcomeBased ? 'show' : 'confirm'} rate ${(qual * 100).toFixed(0)}% ≥ ${(qualBase * 100).toFixed(0)}% average.`);
    } else if (costIdx !== null && (costIdx > 1.15 || (qual !== null && qual < qualBase - 0.05))) {
      decision = 'FIX';
      if (costIdx > 1.15) reasons.push(`${costLabel} is ${costIdx.toFixed(2)}× blended.`);
      if (qual !== null && qual < qualBase - 0.05) reasons.push(`${outcomeBased ? 'Show' : 'Confirm'} rate ${(qual * 100).toFixed(0)}% is below the ${(qualBase * 100).toFixed(0)}% average.`);
    } else reasons.push('Efficiency and quality are within ±15% of the blended average.');
    if (c.spend <= 0 && c.registrations >= MIN_REGS && decision !== 'STOPPED') reasons.push('Zero/near-zero paid spend — scaling needs people time, not money.');
    c.decision = decision === 'STOPPED' ? decision : c.decision_override || decision;
    c.decision_model = decision;
    c.reasons = reasons;
  }

  // ---------- targets, gaps, bottleneck ----------
  const t = target || {};
  const gap = {
    identified: extPeople.length - (t.identified_goal || 0),
    registrations: regs.length - (t.registration_goal || 0),
    visitors: visitors.size - (t.visitor_goal || 0),
    budget_left: (t.budget || 0) - spend,
  };
  const requiredRegRate = div(t.registration_goal, t.identified_goal);
  const requiredShowRate = div(t.visitor_goal, t.registration_goal);
  const actualRegRate = div(regs.length, extPeople.length);
  const actualShowRate = div(visitors.size, regs.length);
  const stages = [
    { stage: 'Identified people', actual: extPeople.length, goal: t.identified_goal, attainment: r3(div(extPeople.length, t.identified_goal)) },
    { stage: 'Identified → registration', actual: r3(actualRegRate), goal: r3(requiredRegRate), attainment: r3(div(actualRegRate, requiredRegRate)) },
    { stage: 'Registration → verified visitor', actual: r3(actualShowRate), goal: r3(requiredShowRate), attainment: phase === 'pre-event' ? null : r3(div(actualShowRate, requiredShowRate)) },
  ];
  const ranked = stages.filter((s) => s.attainment !== null).sort((a, b) => a.attainment - b.attainment);
  const bottleneck = ranked[0] || null;

  // ---------- projection (pre-event) ----------
  const daysToEvent = Math.max(0, daysBetween(asOf, eventDay1));
  const regs14 = regs.filter((r) => r.registered_at.slice(0, 10) > addDays(asOf, -14)).length;
  const pace = regs14 / 14;
  const projRegs = Math.round(regs.length + pace * daysToEvent);
  const planShow = requiredShowRate || 0.6875;
  const projection = {
    days_to_event: daysToEvent, reg_pace_14d: r1(pace), projected_registrations: phase === 'pre-event' ? projRegs : regs.length,
    show_rate_assumption: r3(planShow), show_rate_source: 'visitor goal ÷ registration goal of the active plan (no future data used)',
    projected_visitors: phase === 'pre-event' ? Math.round(projRegs * planShow) : visitors.size,
    required_daily_regs: phase === 'pre-event' && daysToEvent ? r1(Math.max(0, -gap.registrations) / daysToEvent) : null,
    budget_pacing: r3(div(spend, t.budget)),
    time_elapsed: r3(Math.min(1, div(daysBetween(ev.history_start, asOf), daysBetween(ev.history_start, eventDay1)))),
  };

  // ---------- daily series ----------
  const series = buildSeries(d, asOf, isExt);

  // ---------- engagement & timing insights ----------
  const regPersonVisited = (pid) => visitors.has(pid);
  const lift = {};
  for (const type of Object.keys(personsByType)) {
    const set = [...personsByType[type]].filter((p) => registrants.has(p));
    lift[type] = { registrants: set.length, attendance: r3(div(set.filter(regPersonVisited).length, set.length)) };
  }
  const baseAttendance = r3(div(registrantVisitors, regs.length));
  const leadBuckets = [[0, 7], [8, 14], [15, 28], [29, 56], [57, 999]].map(([a, b]) => {
    const rs = regs.filter((r) => { const L = daysBetween(r.registered_at.slice(0, 10), eventDay1); return L >= a && L <= b; });
    return { label: b === 999 ? `${a}+ days` : `${a}–${b} days`, registrations: rs.length, attendance: r3(div(rs.filter((r) => visitors.has(r.person_id)).length, rs.length)) };
  });
  const statusAttendance = {};
  for (const s of Object.keys(statusCount)) {
    const rs = regs.filter((r) => regStatus.get(r.id) === s);
    statusAttendance[s] = r3(div(rs.filter((r) => visitors.has(r.person_id)).length, rs.length));
  }

  const result = {
    as_of: asOf, phase, generated_version: version,
    event: { name: ev.name, starts: ev.starts_at, ends: ev.ends_at, history_start: ev.history_start, history_end: ev.history_end, timezone: ev.timezone, currency: ev.currency },
    target: t, targets: d.targets,
    totals: {
      impressions: sum(mkt, 'impressions'), clicks: sum(mkt, 'clicks'), reported_reach: sum(mkt, 'reach'),
      sessions: sum(mkt, 'sessions'), reg_starts: sum(mkt, 'reg_starts'),
      identified: extPeople.length, identified_campaign: extPeople.length - walkIns.length, walk_ins_identified: walkIns.length,
      registrations: regs.length, ...statusCount,
      visitors: visitors.size, visitors_registered: registrantVisitors, visitors_walk_in: walkInVisitors,
      visitors_attributed: attributedVisitors,
      visitor_days: Object.fromEntries([...visitorDays].map(([k, v]) => [k, v.size])), both_days: bothDays,
      spend, credits: credits.map((c) => ({ campaign: d.campaignName(c.campaign_id), date: c.date, amount: c.spend })),
      excluded_people: excludedPeople.length, excluded_admissions: excludedAdmissions,
    },
    rates: {
      ctr: r3(div(sum(mkt, 'clicks'), sum(mkt, 'impressions'))), session_to_start: r3(div(sum(mkt, 'reg_starts'), sum(mkt, 'sessions'))),
      reg_rate: r3(actualRegRate), show_rate: r3(actualShowRate), confirmed_attendance: statusAttendance.confirmed,
      ...{ blended_cpv: blended.cpv, blended_cpr: blended.cpr, blended_cpi: blended.cpi },
    },
    blended, gap, stages, bottleneck, projection, campaigns,
    ops: {
      denied_people: deniedPeople.size, denied_never_admitted: deniedNeverAdmitted, pending_people: pendingPeople.size,
      pending_never_admitted: pendingNeverAdmitted, manual_only_visitors: manualOnly,
      peak_hour: peak ? { hour: peak[0].replace('T', ' ') + ':00', admissions: peak[1] } : null,
      hourly: Object.entries(hourly).sort().map(([h, n]) => ({ hour: h.replace('T', ' ') + ':00', admissions: n })),
      waitlisted_unconverted: statusCount.waitlisted,
    },
    engagement: { base_attendance: baseAttendance, by_signal: lift, interactions: interByType, lead_time: leadBuckets, status_attendance: statusAttendance },
    series,
  };
  result.insights = buildInsights(result);
  resultCache.set(key, result);
  if (resultCache.size > 40) resultCache.delete(resultCache.keys().next().value);
  return result;
}

function buildSeries(d, asOf, isExt) {
  const start = d.event.history_start;
  const end = asOf;
  const n = Math.max(0, daysBetween(start, end)) + 1;
  const idx = (iso) => daysBetween(start, iso.slice(0, 10));
  const arr = () => new Array(n).fill(0);
  const ident = arr(), regs = arr(), spend = arr(), vis = arr(), conf = arr(), canc = arr();
  for (const p of d.people) if (p.type === 'external') { const i = idx(p.first_seen); if (i >= 0 && i < n) ident[i]++; }
  const extRegs = new Set();
  for (const r of d.registrations) if (isExt(r.person_id)) { extRegs.add(r.id); const i = idx(r.registered_at); if (i >= 0 && i < n) regs[i]++; }
  for (const m of d.marketing) { const i = idx(m.date); if (i >= 0 && i < n) spend[i] += m.spend; }
  const firstAdmit = new Map();
  for (const c of d.checkins) if (c.result === 'admitted' && c.verification === 'verified' && isExt(c.person_id) && !firstAdmit.has(c.person_id)) firstAdmit.set(c.person_id, c.occurred_at);
  for (const t of firstAdmit.values()) { const i = idx(t); if (i >= 0 && i < n) vis[i]++; }
  for (const [rid, hist] of d.histByReg) {
    if (!extRegs.has(rid)) continue;
    let prev = null;
    for (const h of hist) {
      const i = idx(h.effective_at);
      if (i >= n) break;
      const j = Math.max(0, i);
      if (prev === 'confirmed') conf[j]--; if (prev === 'cancelled') canc[j]--;
      if (h.status === 'confirmed') conf[j]++; if (h.status === 'cancelled') canc[j]++;
      prev = h.status;
    }
  }
  const out = [];
  let ci = 0, cr = 0, cs = 0, cv = 0, cc = 0, cx = 0;
  for (let i = 0; i < n; i++) {
    ci += ident[i]; cr += regs[i]; cs += spend[i]; cv += vis[i]; cc += conf[i]; cx += canc[i];
    out.push({ date: addDays(start, i), identified: ident[i], registrations: regs[i], spend: spend[i], visitors: vis[i], cum_identified: ci, cum_registrations: cr, cum_spend: cs, cum_visitors: cv, confirmed: cc, cancelled: cx });
  }
  return out;
}

function pct(x) { return x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`; }
const inr = (x) => (x === null || x === undefined ? 'n/a' : '₹' + Math.round(x).toLocaleString('en-IN'));

function buildInsights(m) {
  const out = [];
  const t = m.target;
  const T = m.totals;
  if (m.bottleneck) {
    const b = m.bottleneck;
    out.push({ severity: b.attainment < 0.95 ? 'high' : 'info', title: `Primary bottleneck: ${b.stage}`,
      text: b.stage.includes('→') ? `Actual ${pct(b.actual)} vs ${pct(b.goal)} implied by the ${t.version} (${pct(b.attainment)} of required).` : `${b.actual.toLocaleString('en-IN')} vs goal ${b.goal.toLocaleString('en-IN')}.` });
  }
  const cut = m.campaigns.filter((c) => c.decision === 'CUT');
  const scale = m.campaigns.filter((c) => c.decision === 'SCALE');
  if (cut.length) {
    const sp = cut.reduce((a, c) => a + c.spend, 0);
    const pre = m.phase === 'pre-event';
    const vis = cut.reduce((a, c) => a + (pre ? c.registrations : c.visitors), 0);
    const base = pre ? T.registrations : T.visitors_attributed;
    out.push({ severity: 'high', title: `${cut.map((c) => c.name).join(' & ')} absorb ${pct(sp / Math.max(1, T.spend))} of spend`,
      text: `They produced ${vis.toLocaleString('en-IN')} of ${base.toLocaleString('en-IN')} ${pre ? 'registrations' : 'attributed visitors'} (${pct(vis / Math.max(1, base))}).` });
  }
  if (scale.length) {
    const best = [...scale].sort((a, b) => (a.cpv || a.cpr) - (b.cpv || b.cpr))[0];
    out.push({ severity: 'good', title: `Most efficient: ${best.name}`, text: `${m.phase === 'pre-event' ? 'Cost per registration ' + inr(best.cpr) : 'Cost per verified visitor ' + inr(best.cpv) + ', show rate ' + pct(best.show_rate)}. ${scale.length} campaigns qualify to scale.` });
  }
  if (T.waitlisted > 0 && m.phase !== 'pre-event') out.push({ severity: 'medium', title: `${T.waitlisted} waitlisted registrants never converted`, text: 'None of the waitlisted or still-"interested" registrants attended — a capacity/communication leak, not a demand problem.' });
  if (m.ops.denied_never_admitted + m.ops.pending_never_admitted > 0 && m.phase !== 'pre-event') out.push({ severity: 'medium', title: 'Gate friction', text: `${m.ops.denied_never_admitted} denied and ${m.ops.pending_never_admitted} pending/unverified people were never admitted. Peak ${m.ops.peak_hour ? m.ops.peak_hour.admissions + ' admissions at ' + m.ops.peak_hour.hour : 'n/a'}.` });
  const b = m.engagement.by_signal;
  if (b.event_question_submitted && b.nurture_email_opened && m.phase !== 'pre-event') out.push({ severity: 'info', title: 'Engagement signals that predict attendance', text: `Question submitters attend ${pct(b.event_question_submitted.attendance)}, brochure downloaders ${pct(b.brochure_download ? b.brochure_download.attendance : null)}, email openers ${pct(b.nurture_email_opened.attendance)} vs ${pct(m.engagement.base_attendance)} baseline.` });
  if (m.phase === 'pre-event') out.push({ severity: m.projection.projected_registrations < t.registration_goal ? 'high' : 'good', title: `Projection: ${m.projection.projected_registrations.toLocaleString('en-IN')} registrations by event day`, text: `At ${m.projection.reg_pace_14d}/day (14-day pace). Need ${m.projection.required_daily_regs}/day to reach ${t.registration_goal.toLocaleString('en-IN')}. Spend pacing ${pct(m.projection.budget_pacing)} of budget vs ${pct(m.projection.time_elapsed)} of time.` });
  return out;
}

// Sum metrics for an arbitrary window (used by the chatbot for date-range questions).
function windowStats(from, to, campaignId) {
  const d = load();
  const isExt = (pid) => (d.personById.get(pid) || {}).type === 'external';
  const inW = (iso) => iso && iso.slice(0, 10) >= from && iso.slice(0, 10) <= to;
  const cf = (cid) => !campaignId || cid === campaignId;
  const mkt = d.marketing.filter((m) => inW(m.date) && cf(m.campaign_id));
  const s = (f) => mkt.reduce((a, x) => a + (x[f] || 0), 0);
  const ppl = d.people.filter((p) => p.type === 'external' && inW(p.first_seen) && cf(p.campaign_id));
  const rg = d.registrations.filter((r) => isExt(r.person_id) && inW(r.registered_at) && cf(r.campaign_id));
  const adm = new Set(d.checkins.filter((c) => c.result === 'admitted' && c.verification === 'verified' && isExt(c.person_id) && inW(c.occurred_at) && (!campaignId || (d.personById.get(c.person_id) || {}).campaign_id === campaignId)).map((c) => c.person_id));
  return { from, to, campaign: campaignId ? d.campaignName(campaignId) : 'All campaigns', spend: s('spend'), impressions: s('impressions'), clicks: s('clicks'), sessions: s('sessions'), reg_starts: s('reg_starts'), identified: ppl.length, registrations: rg.length, visitors_admitted_in_window: adm.size, cpr: r1(div(s('spend'), rg.length)) };
}

// Budget reallocation what-if. Marginal cost assumption: moved money buys visitors at the
// receiving campaign's average CPV × a diminishing-returns factor; removed money loses visitors
// at the source campaign's average CPV (a conservative estimate of the downside).
function whatIf(moves, { diminishing = 1.3, asOf } = {}) {
  const m = compute(asOf);
  const byId = new Map(m.campaigns.map((c) => [c.id, c]));
  let delta = 0; const lines = [];
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!Number.isFinite(diminishing) || diminishing < 1 || diminishing > 3) throw bad('Diminishing-returns factor must be between 1 and 3');
  const remaining = new Map(m.campaigns.map((c) => [c.id, Math.max(0, c.spend)]));
  const unitCost = (c) => c.cpv || (c.cpr ? c.cpr / Math.max(0.01, m.projection.show_rate_assumption) : null);
  for (const mv of moves) {
    const from = byId.get(mv.from), to = byId.get(mv.to);
    if (!from || !to) throw bad('Unknown campaign in move');
    if (from.id === to.id) throw bad('A move needs two different campaigns');
    const fromCpv = unitCost(from), baseTo = unitCost(to);
    if (!fromCpv || !baseTo) throw bad(`${!fromCpv ? from.name : to.name} has no registrations/visitors yet, so its cost per visitor is unknown`);
    // Several moves may draw on the same source, so cap against what is left, not the total spend.
    const avail = remaining.get(from.id);
    const amt = Math.min(mv.amount, avail);
    remaining.set(from.id, avail - amt);
    const toCpv = baseTo * diminishing;
    const lost = amt / fromCpv, gained = amt / toCpv;
    delta += gained - lost;
    const capped = amt < mv.amount;
    lines.push({ from: from.name, to: to.name, requested: mv.amount, amount: amt, visitors_lost: r1(lost), visitors_gained: r1(gained), net: r1(gained - lost), from_cpv: r1(fromCpv), to_marginal_cpv: r1(toCpv),
      caveat: [capped ? `Capped at ${inr(amt)}: ${from.name} only has ${inr(avail)} of spend left to move.` : null,
        to.spend < 20000 && amt > 0 ? `${to.name} historically ran on ${inr(to.spend)}; absorbing ${inr(amt)} more may need people/partners, not just money.` : null].filter(Boolean).join(' ') || null });
  }
  return { assumptions: { diminishing_returns_factor: diminishing, basis: m.phase === 'pre-event' ? 'CPR ÷ plan show-rate' : 'observed CPV' }, lines, net_visitors: r1(delta), baseline_visitors: m.totals.visitors, new_visitors: Math.round(m.totals.visitors + delta) };
}

module.exports = { compute, invalidate, load, windowStats, whatIf, defaultAsOf, addDays, pct, inr };
