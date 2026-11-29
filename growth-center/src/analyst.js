'use strict';
// Growth Analyst: the embedded AI assistant.
// Architecture: (1) NLU extracts entities + intent, (2) a deterministic tool layer answers from
// compute()/windowStats()/whatIf()/recommendations() so every number is reproducible,
// (3) optional Gemini handles open-ended questions using ONLY a compact JSON data context,
// (4) every write (task create/update) is staged as a proposal and executed only after the
// user confirms. Conversation state (last intent, entities, pending proposal) enables follow-ups.
const { db, nowIst } = require('./db');
const metrics = require('./metrics');
const ws = require('./workspace');
const nlu = require('./nlu');
const { recommendations, campaignAdvice } = require('./recommend');
const llm = require('./llm');

const { inr, pct, addDays } = metrics;
const n0 = (x) => (x === null || x === undefined ? 'n/a' : Math.round(x).toLocaleString('en-IN'));
const today = () => nowIst().slice(0, 10);

// ---------------- conversation state ----------------
function loadState(cid) {
  const r = db.prepare('SELECT state FROM conversations WHERE id=?').get(cid);
  return r ? JSON.parse(r.state) : {};
}
function saveState(cid, s) {
  db.prepare('INSERT INTO conversations (id, state, updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at').run(cid, JSON.stringify(s), nowIst());
}
function history(cid, limit = 100) {
  return db.prepare('SELECT role, content, payload, at FROM chat_messages WHERE conversation_id=? ORDER BY id DESC LIMIT ?').all(cid, limit).reverse()
    .map((r) => ({ role: r.role, content: r.content, at: r.at, ...(r.payload ? JSON.parse(r.payload) : {}) }));
}
function record(cid, role, content, payload) {
  db.prepare('INSERT INTO chat_messages (conversation_id, role, content, payload, at) VALUES (?,?,?,?,?)').run(cid, role, content, payload ? JSON.stringify(payload) : null, nowIst());
}
function clear(cid) { db.prepare('DELETE FROM chat_messages WHERE conversation_id=?').run(cid); db.prepare('DELETE FROM conversations WHERE id=?').run(cid); }

// ---------------- metric access ----------------
function totalMetric(m, key) {
  const T = m.totals;
  const map = {
    cpv: m.blended.cpv, cpr: m.blended.cpr, cpi: m.blended.cpi, show_rate: m.rates.show_rate, reg_rate: m.rates.reg_rate,
    opt_out_rate: m.blended.opt_out_rate, cancel_rate: T.registrations ? T.cancelled / T.registrations : null,
    confirm_rate: T.registrations ? T.confirmed / T.registrations : null, ctr: m.rates.ctr, spend: T.spend, visitors: T.visitors,
    registrations: T.registrations, confirmed: T.confirmed, waitlisted: T.waitlisted, identified: T.identified,
    impressions: T.impressions, clicks: T.clicks, sessions: T.sessions, reach: T.reported_reach,
  };
  return map[key];
}
function fmt(meta, v) {
  if (v === null || v === undefined || Number.isNaN(v)) return 'n/a';
  if (meta.rate) return pct(v);
  if (meta.money) return inr(v);
  return n0(v);
}
const metaOf = (key) => nlu.METRICS.find((x) => x.key === key) || { key, label: key };
const campMetric = (c, key) => (key === 'reach' ? c.reach : c[key]);

function table(headers, rows) {
  return `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n` + rows.map((r) => `| ${r.join(' | ')} |`).join('\n');
}

const DECISION_EMOJI = { SCALE: '🟢 SCALE', MAINTAIN: '🔵 MAINTAIN', FIX: '🟠 FIX', CUT: '🔴 CUT', LEARN: '⚪ LEARN', STOPPED: '⚫ STOPPED' };

// ---------------- handlers ----------------
const H = {};

H.greet = (ctx) => ({ text: `Hi! I'm your growth analyst for **${ctx.m.event.name}**, grounded in the live data (as of **${ctx.m.as_of}**). Ask me what's working, why we missed target, what to do next, or ask me to turn a recommendation into tasks.`, suggestions: ['How are we doing vs target?', 'Which campaign has the best cost per visitor?', 'What should we do next?'] });

H.smalltalk = (ctx) => {
  const t = ctx.t;
  const sugg = ['How are we doing vs target?', 'What should we do next?', 'Help'];
  if (/\b(thanks?|thank you|thx|cool|great|nice|awesome)\b/.test(t)) return { text: "You're welcome! Anything else you'd like me to check — a campaign, a what-if, or the task board?", suggestions: sugg };
  if (/\b(bye|goodbye|see you|good night)\b/.test(t)) return { text: 'Bye! Your tasks and edits are saved — pick up any time.', suggestions: [] };
  if (/\b(who|what) are you|are you (a bot|human|ai|real)\b/.test(t)) return { text: `I'm the AI growth analyst built into this command center. I read the live CampusFest database (snapshot **${ctx.m.as_of}**), explain what's working and why, simulate budget moves and turn recommendations into tasks — always asking before I change anything.`, suggestions: sugg };
  return { text: `I'm doing well, thanks for asking! 😊 Quick pulse as of **${ctx.m.as_of}**: **${ctx.m.totals.visitors.toLocaleString('en-IN')}** verified visitors from **${ctx.m.totals.registrations.toLocaleString('en-IN')}** registrations. Want the full picture vs target, or what to do next?`, suggestions: sugg };
};

H.help = (ctx) => ({
  text: `Here is what I can do — every number comes from the live database (snapshot **${ctx.m.as_of}**):\n
- **Measure:** "How many verified visitors did we get?", "Spend in March for paid social?", "Status as of 15 Mar?"
- **Diagnose:** "Why did we miss the visitor target?", "Why is Creator Partners expensive?", "Where is the funnel leaking?"
- **Compare & rank:** "Compare referrals vs paid social", "Rank campaigns by show rate"
- **Decide:** "What should we do next?", "Should we stop paid social?", "What if we move ₹30k from paid social to college partnerships?"
- **Execute:** "Turn these into tasks", "Create a task for Meera to sign 5 new colleges by 15 Dec", "Mark task 2 done", "Show overdue tasks"
- **Explain:** "How do you calculate visitors?"\n
I'll tell you plainly when the dataset can't answer something (e.g. demographics, colleges, revenue).`,
  suggestions: ['What is the main bottleneck?', 'Rank campaigns by CPV', 'Show my open tasks'],
});

H.overview = (ctx) => {
  const { m } = ctx; const T = m.totals; const t = m.target;
  const st = (a, g) => (g ? `${n0(a)} / ${n0(g)} (${pct(a / g)})` : n0(a));
  const rows = [
    ['Identified external people', st(T.identified, t.identified_goal), T.identified >= t.identified_goal ? '✅' : '❌'],
    ['Registrations', st(T.registrations, t.registration_goal), T.registrations >= t.registration_goal ? '✅' : '❌'],
    ['Unique verified visitors', st(T.visitors, t.visitor_goal), m.phase === 'pre-event' ? '⏳' : T.visitors >= t.visitor_goal ? '✅' : '❌'],
    ['Net spend', `${inr(T.spend)} / ${inr(t.budget)} (${pct(T.spend / t.budget)})`, T.spend <= t.budget ? '✅' : '⚠️'],
    m.phase === 'pre-event' ? ['Blended cost per registration', inr(m.blended.cpr), ''] : ['Blended cost per verified visitor', inr(m.blended.cpv), ''],
  ];
  let text = `**${m.event.name} — snapshot ${m.as_of} (${m.phase}) vs ${t.version}**\n\n${table(['Metric', 'Actual / Goal', ''], rows)}\n\n`;
  if (m.phase === 'pre-event') text += `**Projection:** ${n0(m.projection.projected_registrations)} registrations and ≈${n0(m.projection.projected_visitors)} visitors by event day at the 14-day pace of ${m.projection.reg_pace_14d}/day (need ${m.projection.required_daily_regs}/day).\n\n`;
  text += `**Key insights**\n${m.insights.slice(0, 4).map((i) => `- **${i.title}** — ${i.text}`).join('\n')}`;
  return { text, suggestions: ['Why did we miss the target?', 'What should we do next?', 'Compare all campaigns'] };
};

H.metric = (ctx) => {
  const { m, ent } = ctx;
  const keys = ent.metrics.length ? ent.metrics.map((x) => x.key) : ctx.state.lastMetrics || ['visitors'];
  const range = ent.dates.range;
  if (range) return windowAnswer(ctx, keys, range);
  const camps = ent.campaigns;
  if (camps.length) {
    const rows = camps.map((id) => { const c = m.campaigns.find((x) => x.id === id); return [c.name, ...keys.map((k) => fmt(metaOf(k), campMetric(c, k)))]; });
    rows.push(['**All campaigns**', ...keys.map((k) => fmt(metaOf(k), totalMetric(m, k)))]);
    return { text: `As of **${m.as_of}**:\n\n${table(['Campaign', ...keys.map((k) => metaOf(k).label)], rows)}${caveats(keys, m)}`, keepMetrics: keys, suggestions: [`Why is ${m.campaigns.find((x) => x.id === camps[0]).name} performing this way?`, `Rank campaigns by ${metaOf(keys[0]).label}`] };
  }
  const lines = keys.map((k) => `- **${metaOf(k).label}:** ${fmt(metaOf(k), totalMetric(m, k))}${goalNote(m, k)}`);
  return { text: `As of **${m.as_of}** (external people only, deduplicated):\n\n${lines.join('\n')}${caveats(keys, m)}`, keepMetrics: keys, suggestions: [`Break ${metaOf(keys[0]).label} down by campaign`, 'How are we doing vs target?'] };
};

function goalNote(m, k) {
  const g = { identified: m.target.identified_goal, registrations: m.target.registration_goal, visitors: m.target.visitor_goal, spend: m.target.budget }[k];
  if (!g) return '';
  const a = totalMetric(m, k);
  return ` vs goal ${k === 'spend' ? inr(g) : n0(g)} (${pct(a / g)}, gap ${k === 'spend' ? inr(a - g) : n0(a - g)})`;
}
function caveats(keys, m) {
  const out = [];
  if (keys.includes('reach')) out.push('Reported reach is a summed platform count — **not unique people** — so it cannot be used as a funnel top.');
  if (keys.includes('visitors')) out.push(`Visitors = distinct external people with an *admitted + verified* check-in (${n0(m.totals.visitors_walk_in)} of them are walk-ins with no campaign attribution).`);
  if (keys.some((k) => ['cpv', 'cpr', 'cpi'].includes(k))) out.push('Unit costs use net spend (ledger credits subtracted) and first-touch campaign attribution; walk-ins are excluded from campaign CPV.');
  return out.length ? `\n\n_${out.join(' ')}_` : '';
}

function windowAnswer(ctx, keys, range) {
  const { m, ent } = ctx;
  const camps = ent.campaigns.length ? ent.campaigns : [null];
  const supported = ['spend', 'impressions', 'clicks', 'sessions', 'reg_starts', 'identified', 'registrations', 'visitors', 'cpr'];
  const use = keys.map((k) => (k === 'visitors' ? 'visitors' : k)).filter((k) => supported.includes(k));
  const unsupported = keys.filter((k) => !supported.includes(k));
  const cols = use.length ? use : ['spend', 'registrations', 'cpr'];
  const rows = camps.map((cid) => {
    const s = metrics.windowStats(range.from, range.to, cid);
    return [s.campaign, ...cols.map((k) => (k === 'visitors' ? n0(s.visitors_admitted_in_window) : fmt(metaOf(k), s[k])))];
  });
  let text = `**${range.label}** (${range.from} → ${range.to}):\n\n${table(['Scope', ...cols.map((k) => (metaOf(k).label || k))], rows)}`;
  if (unsupported.length) text += `\n\n_${unsupported.map((k) => metaOf(k).label).join(', ')} can't be computed for a date window — rates/visitor costs depend on event-day outcomes. I showed the window volumes instead; ask without a date for the full-period value._`;
  if (cols.includes('visitors') && range.to < m.event.starts.slice(0, 10)) text += '\n\n_No admissions happen before the event (12–13 Apr), so visitors in this window are 0 by definition._';
  return { text, keepMetrics: cols, keepRange: range, suggestions: ['Show the weekly trend', 'Compare this with the previous period'] };
}

H.rank = (ctx) => {
  const { m, ent, t } = ctx;
  let key = (ent.metrics[0] || {}).key;
  if (!key) key = /\b(efficien|cheap|best|worst|cost)\w*/.test(t) ? (m.phase === 'pre-event' ? 'cpr' : 'cpv') : ctx.state.lastMetrics ? ctx.state.lastMetrics[0] : m.phase === 'pre-event' ? 'cpr' : 'cpv';
  const meta = metaOf(key);
  const lowerBetter = !!meta.lowerBetter;
  const asc = /\b(lowest|least|bottom|worst|cheapest)\b/.test(t) ? !lowerBetter || /\bcheapest\b/.test(t) : lowerBetter;
  const wantWorst = /\b(worst|bottom|least efficient|inefficient|most expensive)\b/.test(t);
  let list = m.campaigns.filter((c) => campMetric(c, key) !== null && campMetric(c, key) !== undefined);
  list.sort((a, b) => (lowerBetter ? campMetric(a, key) - campMetric(b, key) : campMetric(b, key) - campMetric(a, key)));
  if (wantWorst) list.reverse();
  void asc;
  const ctxCols = key === 'cpv' ? ['spend', 'visitors', 'show_rate'] : key === 'cpr' ? ['spend', 'registrations', 'confirm_rate'] : key === 'show_rate' ? ['registrations', 'visitors', 'cpv'] : ['spend', 'visitors', 'cpv'];
  const rows = list.map((c, i) => [i + 1, c.name, `**${fmt(meta, campMetric(c, key))}**`, ...ctxCols.map((k) => fmt(metaOf(k), campMetric(c, k))), DECISION_EMOJI[c.decision]]);
  const top = list[0];
  const blended = totalMetric(m, key);
  return {
    text: `Campaigns ranked by **${meta.label}** (${wantWorst ? 'worst first' : 'best first'}), as of ${m.as_of}:\n\n${table(['#', 'Campaign', meta.label, ...ctxCols.map((k) => metaOf(k).label), 'Decision'], rows)}\n\n**${wantWorst ? 'Worst' : 'Best'}:** ${top.name} at ${fmt(meta, campMetric(top, key))} vs ${fmt(meta, blended)} overall.${caveats([key], m)}`,
    keepMetrics: [key], keepCampaigns: [top.id], suggestions: [`Why is ${top.name} ${wantWorst ? 'so weak' : 'so strong'}?`, 'What should we do next?', `Compare ${list[0].name} vs ${list[list.length - 1].name}`],
  };
};

H.compare = (ctx) => {
  const { m, ent } = ctx;
  const ids = ent.campaigns.length >= 2 ? ent.campaigns : m.campaigns.map((c) => c.id);
  const cs = ids.map((id) => m.campaigns.find((c) => c.id === id));
  const keys = ['spend', 'identified', 'registrations', 'visitors', 'reg_rate', 'show_rate', 'opt_out_rate', 'cpr', 'cpv'];
  const rows = keys.map((k) => {
    const meta = metaOf(k); const vals = cs.map((c) => campMetric(c, k));
    const better = meta.neutral || ['identified', 'registrations', 'visitors'].includes(k) && false ? null : meta.lowerBetter ? Math.min(...vals.filter((v) => v !== null)) : Math.max(...vals.filter((v) => v !== null));
    return [meta.label, ...vals.map((v) => (better !== null && v === better && !meta.neutral ? `**${fmt(meta, v)}**` : fmt(meta, v)))];
  });
  rows.push(['Decision', ...cs.map((c) => DECISION_EMOJI[c.decision])]);
  let text = `**${cs.map((c) => c.name).join(' vs ')}** (as of ${m.as_of}; best value in bold):\n\n${table(['Metric', ...cs.map((c) => c.name)], rows)}`;
  if (cs.length === 2) {
    const [a, b] = cs; const k = a.cpv && b.cpv ? 'cpv' : 'cpr';
    const [w, l] = a[k] <= b[k] ? [a, b] : [b, a];
    text += `\n\n**Verdict:** ${w.name} is **${(l[k] / w[k]).toFixed(1)}× more cost-efficient** (${inr(w[k])} vs ${inr(l[k])} per ${k === 'cpv' ? 'verified visitor' : 'registration'})`;
    if (w.show_rate !== null && l.show_rate !== null) text += ` and its registrants show up at ${pct(w.show_rate)} vs ${pct(l.show_rate)}`;
    text += `. Every ₹10,000 moved from ${l.name} to ${w.name} ≈ ${(10000 / (w[k] * 1.3) - 10000 / l[k]).toFixed(0)} net extra ${k === 'cpv' ? 'visitors' : 'registrations'} (1.3× diminishing-returns haircut).`;
  }
  return { text, keepCampaigns: ids, suggestions: cs.length === 2 ? [`What if we move ₹20k from ${(cs[0].cpv > cs[1].cpv ? cs[0] : cs[1]).name} to ${(cs[0].cpv > cs[1].cpv ? cs[1] : cs[0]).name}?`, 'Why the difference?'] : ['Rank campaigns by CPV', 'What should we do next?'] };
};

H.campaign = (ctx) => {
  const { m, ent } = ctx;
  const id = ent.campaigns[0] || (ctx.state.lastCampaigns || [])[0];
  const c = m.campaigns.find((x) => x.id === id);
  if (!c) return H.rank(ctx);
  const B = m.blended;
  const rows = [
    ['Spend', inr(c.spend), `${pct(c.spend / Math.max(1, m.totals.spend))} of total`],
    ['Identified → Registrations → Visitors', `${n0(c.identified)} → ${n0(c.registrations)} → ${n0(c.visitors)}`, ''],
    ['Registration rate', pct(c.reg_rate), `avg ${pct(B.reg_rate)}`],
    ['Show rate', pct(c.show_rate), `avg ${pct(B.show_rate)}`],
    ['Cost per registration', inr(c.cpr), `avg ${inr(B.cpr)}`],
    ['Cost per verified visitor', inr(c.cpv), `avg ${inr(B.cpv)}`],
    ['Opt-out rate', pct(c.opt_out_rate), `avg ${pct(B.opt_out_rate)}`],
    ['CTR', pct(c.ctr), `avg ${pct(m.rates.ctr)}`],
    ['Last 14 days', `${inr(c.last14_spend)} spend, ${n0(c.last14_regs)} regs`, ''],
  ];
  const tasks = ws.listTasks({ campaign_id: c.id }).filter((x) => x.status !== 'done');
  return {
    text: `**${c.name}** (${c.id}, owner ${c.owner}, status ${c.status}) — as of ${m.as_of}\n\n${table(['Metric', 'Value', 'Benchmark'], rows)}\n\n**Decision: ${DECISION_EMOJI[c.decision]}**${c.decision_override ? ' _(manual override)_' : ''} — ${c.reasons.join(' ')}\n\n**Next moves**\n${campaignAdvice(m, c).map((x) => `- ${x}`).join('\n')}\n\n${tasks.length ? `Open tasks: ${tasks.map((x) => `#${x.id} ${x.title}`).join('; ')}` : 'No open tasks on this campaign.'}`,
    keepCampaigns: [c.id], suggestions: [`Why is ${c.name} ${['CUT', 'FIX'].includes(c.decision) ? 'underperforming' : 'performing well'}?`, `Create a task for ${c.owner} on ${c.name}`, `Compare ${c.name} vs ${m.campaigns.find((x) => x.id !== c.id && x.decision !== c.decision)?.name || 'Paid Social'}`],
  };
};

H.diagnose = (ctx) => {
  const { m, ent, t } = ctx;
  const ids = ent.campaigns.length ? ent.campaigns : /^\s*(why|how come)\s*\??\s*$/.test(t) ? ctx.state.lastCampaigns || [] : [];
  if (ids.length) return { text: ids.map((id) => diagnoseCampaign(m, m.campaigns.find((c) => c.id === id))).join('\n\n---\n\n'), keepCampaigns: ids, suggestions: ['What should we do about it?', 'Turn that into a task'] };
  const T = m.totals, tg = m.target;
  const lines = [];
  lines.push(`**Diagnosis as of ${m.as_of} vs ${tg.version}**`);
  lines.push(table(['Funnel stage', 'Actual', 'Required by plan', 'Attainment'], m.stages.map((s) => [s.stage, s.stage.includes('→') ? pct(s.actual) : n0(s.actual), s.stage.includes('→') ? pct(s.goal) : n0(s.goal), s.attainment === null ? '⏳' : pct(s.attainment)])));
  if (m.bottleneck) lines.push(`**Primary bottleneck → ${m.bottleneck.stage}** (${pct(m.bottleneck.attainment)} of what the plan required). Top-of-funnel was ${T.identified >= tg.identified_goal ? 'on target' : 'short'}: ${n0(T.identified)} identified vs ${n0(tg.identified_goal)}.`);
  const cut = m.campaigns.filter((c) => c.decision === 'CUT');
  const worstReg = [...m.campaigns].filter((c) => c.registrations >= 30).sort((a, b) => a.reg_rate - b.reg_rate)[0];
  const worstShow = [...m.campaigns].filter((c) => c.registrations >= 30 && c.show_rate !== null).sort((a, b) => a.show_rate - b.show_rate)[0];
  const why = [];
  if (worstReg) why.push(`**Mix effect on registration:** ${worstReg.name} contributed ${pct(worstReg.identified / Math.max(1, T.identified_campaign))} of campaign-identified people but registers only ${pct(worstReg.reg_rate)} of them (vs ${pct(m.blended.reg_rate)} avg).`);
  if (m.phase !== 'pre-event' && worstShow) why.push(`**Mix effect on attendance:** ${worstShow.name} registrants show up at ${pct(worstShow.show_rate)} vs ${pct(m.blended.show_rate)} overall.`);
  if (cut.length) why.push(`**Spend concentration:** ${cut.map((c) => c.name).join(' + ')} took ${pct(cut.reduce((a, c) => a + c.spend, 0) / Math.max(1, T.spend))} of spend for ${pct(cut.reduce((a, c) => a + c.visitors, 0) / Math.max(1, T.visitors_attributed))} of attributed visitors.`);
  if (m.phase !== 'pre-event') {
    why.push(`**Status leak:** ${n0(T.waitlisted)} waitlisted + ${n0(T.interested)} unconfirmed registrants → 0% attendance; ${n0(T.cancelled)} cancelled. Confirmed registrants attended at ${pct(m.rates.confirmed_attendance)}.`);
    why.push(`**Gate:** ${m.ops.denied_never_admitted} denied and ${m.ops.pending_never_admitted} pending people never got in; peak ${m.ops.peak_hour ? m.ops.peak_hour.admissions + '/h at ' + m.ops.peak_hour.hour : 'n/a'}.`);
    const lt = m.engagement.lead_time; const early = lt.filter((x) => /29|57/.test(x.label)); const late = lt.filter((x) => !/29|57/.test(x.label));
    const att = (arr) => arr.reduce((a, x) => a + x.attendance * x.registrations, 0) / Math.max(1, arr.reduce((a, x) => a + x.registrations, 0));
    why.push(`**Timing:** registrations made >28 days out attended at ${pct(att(early))} vs ${pct(att(late))} for the last 4 weeks — early sign-ups decay without reminders.`);
  } else {
    why.push(`**Pace:** ${m.projection.reg_pace_14d} registrations/day over the last 14 days vs ${m.projection.required_daily_regs}/day needed; spend pacing ${pct(m.projection.budget_pacing)} of budget with ${pct(m.projection.time_elapsed)} of the runway used.`);
  }
  const gapV = tg.visitor_goal - T.visitors;
  if (m.phase !== 'pre-event' && gapV > 0) {
    const fromShow = Math.round(T.registrations * (tg.visitor_goal / tg.registration_goal) - T.visitors_registered - T.visitors_walk_in);
    const fromRegs = Math.round((tg.registration_goal - T.registrations) * (tg.visitor_goal / tg.registration_goal));
    why.push(`**Gap decomposition (${n0(gapV)} visitors short):** ≈${n0(fromRegs)} from the registration shortfall (${n0(tg.registration_goal - T.registrations)} regs × plan show-rate ${pct(tg.visitor_goal / tg.registration_goal)}); the remainder is offset/explained by show-rate and walk-ins (${n0(T.visitors_walk_in)} walk-ins added; registrant show rate ${pct(m.blended.show_rate)} beat the plan's ${pct(tg.visitor_goal / tg.registration_goal)} by ${n0(-fromShow)} visitors).`);
  }
  lines.push(`**Why**\n${why.map((x) => `- ${x}`).join('\n')}`);
  return { text: lines.join('\n\n'), suggestions: ['What should we do next?', 'Why is Paid Social expensive?', 'Show gate operations'] };
};

function diagnoseCampaign(m, c) {
  if (!c) return 'I could not find that campaign.';
  const B = m.blended; const out = [];
  const stage = [];
  if (c.ctr !== null && m.rates.ctr) stage.push({ s: 'Ad/creative engagement (CTR)', v: c.ctr / m.rates.ctr, txt: `CTR ${pct(c.ctr)} vs ${pct(m.rates.ctr)}` });
  if (c.reg_rate !== null) stage.push({ s: 'Identified → registration', v: c.reg_rate / B.reg_rate, txt: `${pct(c.reg_rate)} vs ${pct(B.reg_rate)}` });
  if (c.show_rate !== null && m.phase !== 'pre-event') stage.push({ s: 'Registration → verified visitor', v: c.show_rate / B.show_rate, txt: `${pct(c.show_rate)} vs ${pct(B.show_rate)}` });
  if (c.confirm_rate !== null) stage.push({ s: 'Confirmation', v: c.confirm_rate / (m.totals.confirmed / m.totals.registrations), txt: `${pct(c.confirm_rate)} vs ${pct(m.totals.confirmed / m.totals.registrations)}` });
  if (c.opt_out_rate !== null) stage.push({ s: 'Audience fit (opt-outs)', v: B.opt_out_rate / Math.max(0.001, c.opt_out_rate), txt: `opt-outs ${pct(c.opt_out_rate)} vs ${pct(B.opt_out_rate)}` });
  stage.sort((a, b) => a.v - b.v);
  out.push(`**Why ${c.name} is ${DECISION_EMOJI[c.decision]}** — ${c.reasons.join(' ')}`);
  out.push(table(['Stage', 'This campaign vs average', 'Index'], stage.map((s) => [s.s, s.txt, `${s.v >= 1 ? '🟢' : s.v >= 0.9 ? '🟡' : '🔴'} ${s.v.toFixed(2)}`])));
  const weakest = stage[0];
  if (weakest && weakest.v < 0.95) out.push(`**Root cause:** the weakest stage is **${weakest.s}** (${weakest.txt}). ${c.spend > 0 ? `Combined with ${inr(c.spend)} of spend this drives CPV to ${inr(c.cpv)} vs ${inr(B.cpv)} blended.` : ''}`);
  else out.push(`**Strength:** every stage is at or above average; ${c.spend > 0 ? `CPV ${inr(c.cpv)} vs ${inr(B.cpv)} blended` : 'it runs on near-zero spend'}. The constraint on scaling is capacity (people/partners), not demand.`);
  out.push(`**Next moves**\n${campaignAdvice(m, c).map((x) => `- ${x}`).join('\n')}`);
  return out.join('\n\n');
}

H.recommend = (ctx) => {
  const { m, ent, t } = ctx;
  const camp = ent.campaigns[0];
  if (camp && /\b(should we|stop|kill|cut|scale|pause|continue|keep)\b/.test(t)) {
    const c = m.campaigns.find((x) => x.id === camp);
    const verdict = { SCALE: 'Yes — scale it', MAINTAIN: 'Keep it, but don\'t add budget yet', FIX: 'Don\'t stop it outright — fix it first with one controlled test', CUT: 'Yes — cut it back hard', LEARN: 'Not enough evidence either way', STOPPED: 'It is already stopped' }[c.decision];
    const recs = recommendations(m, { campaignId: camp });
    const proposal = recs.flatMap((r) => r.tasks).filter((x) => !x.campaign_id || x.campaign_id === camp).slice(0, 3);
    return {
      text: `**${verdict}.** ${c.name} is ${DECISION_EMOJI[c.decision]}: ${c.reasons.join(' ')}\n\n**What to do**\n${campaignAdvice(m, c).map((x) => `- ${x}`).join('\n')}${proposal.length ? `\n\nI can create ${proposal.length === 1 ? 'this task' : 'these tasks'}:\n${proposalList(proposal, m)}\n\n**Create ${proposal.length === 1 ? 'it' : 'them'}?** (yes / no / "only 1")` : ''}`,
      pending: proposal.length ? { kind: 'tasks', tasks: proposal } : null, keepCampaigns: [camp], suggestions: proposal.length ? ['Yes, create them', 'No'] : ['What should we do next?'],
    };
  }
  let recs = recommendations(m);
  const focus = /show[- ]?(up|rate)|attend|no[- ]?show|turn ?out|remind|whatsapp|waitlist/.test(t) ? ['showup-engine']
    : /\bcreator|influencer/.test(t) ? ['creator-pilot']
    : /\bunlock|milestone|referral/.test(t) ? ['unlock-festival', 'college-wars']
    : /\bcollege|ambassador|partner|campus|wars|blitz/.test(t) ? ['college-wars', 'college-blitz']
    : /\bregistration|sign[- ]?ups?|conver|pace/.test(t) ? ['unlock-festival', 'college-blitz']
    : /\bbudget|spend|cost|cpv|efficien|alloc/.test(t) ? ['creator-pilot', 'college-wars'] : null;
  if (focus) {
    recs = [...recs.filter((r) => focus.includes(r.id)), ...recs.filter((r) => !focus.includes(r.id))].map((r, i) => ({ ...r, rank: i + 1 }));
  }
  const top = recs.slice(0, /\btop ?3|three\b/.test(t) ? 3 : 5);
  const text = `**Growth strategies (snapshot ${m.as_of}):**\n\n` + top.map((r) => `**${r.rank}. ${r.title}**${r.verdict ? ` — \`${r.verdict}\`` : ''}\n- _What it does:_ ${r.what_it_does || r.title}\n- _Evidence:_ ${r.evidence}\n- _Calculation:_ ${r.calculation || r.impact}\n- _Impact:_ ${r.impact}\n- _Budget & timeline:_ ${r.budget || 'Within existing budget'} · ${r.timeline || '2–3 weeks'}\n- _KPI:_ ${r.kpi}`).join('\n\n') +
    `\n\nWant me to turn these into tasks with owners and deadlines? Say **"yes"**, **"only 1 and 2"**, or **"no"**.`;
  const tasks = top.flatMap((r) => r.tasks.slice(0, 2).map((x) => ({ ...x, rec: r.rank })));
  return { text, pending: { kind: 'tasks', tasks, byRec: true }, keepRecs: top.map((r) => r.id), suggestions: ['Yes, create the tasks', 'Only 1 and 2', 'What if we move ₹30k from Paid Social to College Partnerships?'] };
};

function proposalList(tasks, m) {
  return tasks.map((x, i) => {
    const c = x.campaign_id ? m.campaigns.find((k) => k.id === x.campaign_id) : null;
    const owner = x.owner_id ? (ws.listOwners().find((o) => o.id === x.owner_id) || {}).name : c ? c.owner : 'unassigned';
    return `${i + 1}. **${x.title}** — owner ${owner}, due ${x.due_date || '—'}, priority ${x.priority || 'medium'}${x.kpi ? `, KPI: ${x.kpi}` : ''}`;
  }).join('\n');
}

H.whatif = (ctx) => {
  const { m, ent, t } = ctx;
  const ids = ent.campaigns;
  let moves = [];
  const fromM = /\bfrom\s+(.+?)\s+(?:to|into|towards)\s+(.+)/.exec(t);
  const amount = ent.amounts.find((a) => a >= 500) || null;
  if (fromM) {
    const from = nlu.extract(fromM[1], ctx.nluCtx).campaigns[0];
    const tos = nlu.extract(fromM[2], ctx.nluCtx).campaigns.filter((x) => x !== from);
    const fc = m.campaigns.find((c) => c.id === from);
    const amt = amount || (ent.percent && fc ? fc.spend * ent.percent : fc ? fc.spend * 0.5 : 0);
    if (from && tos.length) moves = tos.map((to) => ({ from, to, amount: amt / tos.length }));
  } else if (/\b(stop\w*|cut\w*|kill\w*|paus\w*|remov\w*|drop\w*|cancel\w*|without)\b/.test(t) && ids.length) {
    const from = ids[0]; const fc = m.campaigns.find((c) => c.id === from);
    const amt = amount || fc.spend * (ent.percent || 1);
    const scale = m.campaigns.filter((c) => c.decision === 'SCALE' && c.id !== from);
    const targets = ids.length > 1 ? ids.slice(1) : scale.map((c) => c.id);
    if (/\b(save|saving|no realloc|without realloc|don't realloc)\b/.test(t) || !targets.length) {
      const lost = amt / (fc.cpv || fc.cpr / 0.7);
      return { text: `**What if we ${/pause|stop|kill/.test(t) ? 'stopped' : 'cut'} ${fc.name} by ${inr(amt)} and banked the money?**\n\n- Visitors lost (at its ${inr(fc.cpv)} CPV): ≈ **${n0(lost)}**\n- Budget saved: **${inr(amt)}**\n- New total ≈ ${n0(m.totals.visitors - lost)} visitors at ${inr(m.blended.cpv)} → ${inr((m.totals.spend - amt) / Math.max(1, m.totals.visitors_attributed - lost))} blended CPV.\n\n_Linear model using average cost; the real loss is likely smaller because the last rupees of a saturated channel are the least efficient._`, keepCampaigns: [from] };
    }
    moves = targets.map((to) => ({ from, to, amount: amt / targets.length }));
  } else if (ids.length >= 2 && amount) moves = [{ from: ids[0], to: ids[1], amount }];
  if (!moves.length || moves.some((x) => !x.amount)) {
    return { text: 'I can simulate a reallocation, but I need **from**, **to** and an **amount**. Try: _"What if we move ₹30k from Paid Social to College Partnerships and Referrals?"_ or _"What if we stopped Creator Partners?"_', suggestions: ['What if we move ₹30k from Paid Social to College Partnerships?', 'What if we stopped Creator Partners?'] };
  }
  const dim = /\bno diminishing|linear\b/.test(t) ? 1 : 1.3;
  const r = metrics.whatIf(moves, { diminishing: dim, asOf: m.as_of });
  const rows = r.lines.map((l) => [l.from, l.to, inr(l.amount), `−${l.visitors_lost}`, `+${l.visitors_gained}`, `**${l.net > 0 ? '+' : ''}${l.net}**`]);
  const cav = r.lines.map((l) => l.caveat).filter(Boolean);
  return {
    text: `**Scenario: budget reallocation** (snapshot ${m.as_of})\n\n${table(['From', 'To', 'Amount', 'Visitors lost', 'Visitors gained', 'Net'], rows)}\n\n**Result:** ${n0(r.baseline_visitors)} → **${n0(r.new_visitors)} verified visitors** (${r.net_visitors > 0 ? '+' : ''}${r.net_visitors}) on the same total budget.\n\n_Assumptions: money removed loses visitors at the source's average CPV; money added buys visitors at the receiver's average CPV × ${dim} (diminishing returns${dim === 1 ? ' disabled' : ''}). ${cav.join(' ')} This is a planning estimate — validate with a 2-week holdout before committing the full amount._`,
    keepCampaigns: moves.map((x) => x.to), pending: { kind: 'tasks', tasks: [{ title: `Reallocate ${inr(moves.reduce((a, x) => a + x.amount, 0))} from ${m.campaigns.find((c) => c.id === moves[0].from).name} to ${[...new Set(moves.map((x) => m.campaigns.find((c) => c.id === x.to).name))].join(' & ')}`, campaign_id: moves[0].from, priority: 'high', due_date: addDays(today(), 3), kpi: `Net +${Math.round(r.net_visitors)} visitors; blended CPV ≤ ${inr(m.blended.cpv)}`, action_items: ['Run as a 2-week test with 50% of the amount first', 'Track receiving-channel CPV weekly', 'Roll back if receiving CPV rises > 30%'] }] },
    suggestions: ['Yes, create a task for this', 'Try it without diminishing returns', 'What should we do next?'], proposeNote: true,
  };
};

H.trend = (ctx) => {
  const { m, ent } = ctx;
  const s = m.series;
  const weeks = [];
  for (let i = 0; i < s.length; i += 7) {
    const w = s.slice(i, i + 7);
    weeks.push({ start: w[0].date, end: w[w.length - 1].date, identified: w.reduce((a, x) => a + x.identified, 0), regs: w.reduce((a, x) => a + x.registrations, 0), spend: w.reduce((a, x) => a + x.spend, 0), visitors: w.reduce((a, x) => a + x.visitors, 0) });
  }
  let show = weeks;
  if (ent.dates.range) show = weeks.filter((w) => w.end >= ent.dates.range.from && w.start <= ent.dates.range.to);
  const peakR = [...weeks].sort((a, b) => b.regs - a.regs)[0];
  const peakS = [...weeks].sort((a, b) => b.spend - a.spend)[0];
  let text = `**Weekly trend** (to ${m.as_of}):\n\n${table(['Week', 'Identified', 'Registrations', 'Spend', 'CPR', 'Visitors'], show.map((w) => [`${w.start.slice(5)} → ${w.end.slice(5)}`, n0(w.identified), n0(w.regs), inr(w.spend), w.regs ? inr(w.spend / w.regs) : '—', n0(w.visitors)]))}\n\n- **Peak registration week:** ${peakR.start} (${n0(peakR.regs)}) · **Peak spend week:** ${peakS.start} (${inr(peakS.spend)})`;
  if (peakS.start < peakR.start) text += ' — spend peaked *before* registrations, i.e. early spend was front-loaded ahead of intent (lead-time data shows early registrants attend less).';
  if (m.phase === 'pre-event') text += `\n- **Projection:** ${n0(m.projection.projected_registrations)} registrations (${m.projection.reg_pace_14d}/day) vs goal ${n0(m.target.registration_goal)} → need ${m.projection.required_daily_regs}/day. Projected visitors ≈ ${n0(m.projection.projected_visitors)} using the plan's ${pct(m.projection.show_rate_assumption)} show rate.`;
  return { text, suggestions: ['Which campaign drove the peak?', 'What should we do next?'] };
};

H.ops = (ctx) => {
  const { m } = ctx;
  if (m.phase === 'pre-event') return { text: `The snapshot (${m.as_of}) is before the event, so there are no check-ins yet. Gate metrics become available from ${m.event.starts.slice(0, 10)}.` };
  const o = m.ops; const T = m.totals;
  const top = [...o.hourly].sort((a, b) => b.admissions - a.admissions).slice(0, 5);
  return {
    text: `**Event-day operations** (verified admissions, external only)\n\n${table(['Metric', 'Value'], [
      ['Unique verified visitors', n0(T.visitors)], ...Object.entries(T.visitor_days).map(([d, v]) => [`Visitors on ${d}`, n0(v)]), ['Attended both days', n0(T.both_days)],
      ['Walk-ins (no registration)', n0(T.visitors_walk_in)], ['Visitors admitted only via manual check-in', n0(o.manual_only_visitors)],
      ['People denied at least once', n0(o.denied_people)], ['…never admitted', n0(o.denied_never_admitted)], ['Pending/unverified, never admitted', n0(o.pending_never_admitted)],
      ['Peak hour', o.peak_hour ? `${o.peak_hour.hour} — ${o.peak_hour.admissions} admissions` : 'n/a'],
      ['Excluded (staff/test/internal) admissions', n0(T.excluded_admissions)]])}\n\n**Busiest hours:** ${top.map((h) => `${h.hour} (${h.admissions})`).join(', ')}.\n\n**Implication:** ${o.denied_never_admitted + o.pending_never_admitted} people turned up but were lost at the gate, and ${pct(o.manual_only_visitors / Math.max(1, T.visitors))} of visitors needed manual handling — pre-verified QR passes and extra lanes around ${o.peak_hour ? o.peak_hour.hour.slice(11) : 'peak'} are cheap wins.`,
    suggestions: ['Create a gate-ops task for next edition', 'Why did we miss the visitor target?'],
  };
};

H.engagement = (ctx) => {
  const { m } = ctx;
  const e = m.engagement;
  const order = ['event_question_submitted', 'brochure_download', 'nurture_email_clicked', 'nurture_email_opened', 'nurture_email_sent', 'opted_out'];
  const label = { event_question_submitted: 'Submitted an event question', brochure_download: 'Downloaded brochure', nurture_email_clicked: 'Clicked nurture email', nurture_email_opened: 'Opened nurture email', nurture_email_sent: 'Received nurture email', opted_out: 'Opted out' };
  const rows = order.filter((k) => e.by_signal[k]).map((k) => [label[k], n0(e.by_signal[k].registrants), pct(e.by_signal[k].attendance), `${((e.by_signal[k].attendance - e.base_attendance) * 100).toFixed(1)} pt`]);
  return {
    text: m.phase === 'pre-event' ? `Attendance outcomes aren't known at ${m.as_of} (pre-event), so engagement→attendance lift can't be measured yet. Interaction volumes so far: ${Object.entries(e.interactions).map(([k, v]) => `${k.replace(/_/g, ' ')} ${n0(v)}`).join(', ')}.` :
      `**Which engagement signals predict attendance?** (registrants only; baseline ${pct(e.base_attendance)})\n\n${table(['Signal', 'Registrants', 'Attended', 'Lift vs baseline'], rows)}\n\n**Lead time to event**\n\n${table(['Registered', 'Registrations', 'Attended'], e.lead_time.map((x) => [x.label + ' before', n0(x.registrations), pct(x.attendance)]))}\n\n**Read-out:** high-intent actions (questions, brochure) are real leading indicators; nurture emails show **no lift** (correlational, no holdout — but no evidence they work). Registrations >4 weeks out decay ~7pt, so early sign-ups need reminders.`,
    suggestions: ['Turn this into a show-up task', 'What should we do next?'],
  };
};

H.funnel = (ctx) => {
  const { m } = ctx; const T = m.totals;
  const rows = [
    ['Impressions (anonymous)', n0(T.impressions), ''], ['Clicks', n0(T.clicks), pct(m.rates.ctr) + ' CTR'], ['Landing-page sessions', n0(T.sessions), pct(T.sessions / T.clicks)],
    ['Registration starts (anonymous)', n0(T.reg_starts), pct(m.rates.session_to_start)], ['Identified external people', n0(T.identified), `${n0(T.walk_ins_identified)} walk-ins`],
    ['Registrations', n0(T.registrations), pct(m.rates.reg_rate) + ' of identified'], ['Confirmed (latest status)', n0(T.confirmed), pct(T.confirmed / T.registrations)],
    ['Unique verified visitors', n0(T.visitors), `${pct(m.rates.show_rate)} of registrations`],
  ];
  return { text: `**Funnel** (snapshot ${m.as_of})\n\n${table(['Stage', 'Count', 'Conversion'], rows)}\n\n_The top three rows are anonymous platform counts and are not people; the person-level funnel starts at "identified". Biggest relative drop vs plan: **${m.bottleneck ? m.bottleneck.stage : 'n/a'}**._`, suggestions: ['Why is the funnel leaking there?', 'What should we do next?'] };
};

H.owners = (ctx) => {
  const { m, ent } = ctx;
  const owners = ws.listOwners().filter((o) => !ent.owners.length || ent.owners.includes(o.id));
  const tasks = ws.listTasks();
  const rows = owners.map((o) => {
    const cs = m.campaigns.filter((c) => c.owner_id === o.id);
    const ot = tasks.filter((t) => t.owner_id === o.id && t.status !== 'done');
    return [o.name, o.role || '—', cs.map((c) => `${c.name} ${DECISION_EMOJI[c.decision].split(' ')[0]}`).join(', ') || '—', inr(cs.reduce((a, c) => a + c.spend, 0)), n0(cs.reduce((a, c) => a + c.visitors, 0)), `${ot.length}${ot.filter((x) => x.overdue).length ? ` (${ot.filter((x) => x.overdue).length} overdue)` : ''}`];
  });
  return { text: `**Owners & accountability**\n\n${table(['Owner', 'Role', 'Campaigns', 'Spend', 'Visitors', 'Open tasks'], rows)}`, suggestions: ['Show overdue tasks', 'Create a task for Meera'] };
};

H.task_list = (ctx) => {
  const { ent, t } = ctx;
  let tasks = ws.listTasks();
  if (ent.owners.length) tasks = tasks.filter((x) => ent.owners.includes(x.owner_id));
  if (ent.campaigns.length) tasks = tasks.filter((x) => ent.campaigns.includes(x.campaign_id));
  if (/\boverdue\b/.test(t)) tasks = tasks.filter((x) => x.overdue);
  else if (/\b(done|completed|finished)\b/.test(t)) tasks = tasks.filter((x) => x.status === 'done');
  else if (/\bblocked\b/.test(t)) tasks = tasks.filter((x) => x.status === 'blocked');
  else if (!/\ball\b/.test(t)) tasks = tasks.filter((x) => x.status !== 'done');
  if (!tasks.length) return { text: 'No matching tasks. Ask me "what should we do next?" and I can turn the recommendations into tasks.', suggestions: ['What should we do next?'] };
  const s = ws.taskSummary();
  return { text: `**${tasks.length} task(s)** (${s.open} open overall, ${s.overdue} overdue):\n\n${table(['#', 'Task', 'Campaign', 'Owner', 'Due', 'Status', 'Items'], tasks.slice(0, 25).map((x) => [x.id, x.title, x.campaign_name || '—', x.owner_name || '—', `${x.due_date || '—'}${x.overdue ? ' ⚠️' : ''}`, x.status, `${x.items_done}/${x.items_total}`]))}`, suggestions: [`Mark task ${tasks[0].id} as in progress`, 'Show overdue tasks'] };
};

function parseTaskText(raw, ctx) {
  const { ent, m } = ctx;
  let title = raw.replace(/^\s*(please\s+)?(can you\s+)?(create|add|make|log|open|raise|schedule)\s+(a\s+|an\s+|new\s+)?(high[- ]priority\s+|urgent\s+|critical\s+)?(task|to-?do|action item|ticket)s?\s*/i, '')
    .replace(/^\s*remind\s+(me|us)\s+to\s+/i, '').replace(/^\s*(for|to)\s+/i, '');
  let owner_id = ent.owners[0] || null;
  const om = /^(?:for\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:to|:)\s+/.exec(title);
  if (om && owner_id) title = title.slice(om[0].length);
  const rm = /^\s*remind\s+([A-Za-z]+)\s+to\s+/i.exec(raw);
  if (rm) title = raw.slice(rm[0].length);
  let due = null;
  const dm = /\b(?:by|before|due|on|until)\s+([^,.;]+?)(?:[,.;]|$|\s+(?:with|for|and|priority))/i.exec(title);
  if (dm) {
    const d = nlu.parseOneDate(dm[1].toLowerCase(), +today().slice(0, 4));
    if (d) { due = d < today() ? addDays(d, 365) : d; title = title.replace(dm[0].replace(/[,.;]$/, ''), ''); }
  }
  const rel = /\b(?:in|within)\s+(\d+)\s+(day|week)s?\b/i.exec(title);
  if (!due && rel) { due = addDays(today(), +rel[1] * (rel[2].toLowerCase() === 'week' ? 7 : 1)); title = title.replace(rel[0], ''); }
  if (!due && /\btomorrow\b/i.test(title)) { due = addDays(today(), 1); title = title.replace(/\btomorrow\b/i, ''); }
  if (!due && /\bnext week\b/i.test(title)) { due = addDays(today(), 7); title = title.replace(/\bnext week\b/i, ''); }
  const priority = /\b(critical)\b/i.test(raw) ? 'critical' : /\b(urgent|high[- ]priority|asap|important)\b/i.test(raw) ? 'high' : /\blow[- ]priority\b/i.test(raw) ? 'low' : 'medium';
  title = title.replace(/\b(urgent|high[- ]priority|low[- ]priority|critical|asap)\b/gi, '').replace(/\s+/g, ' ').replace(/^[\s:,-]+|[\s:,.-]+$/g, '');
  title = title.charAt(0).toUpperCase() + title.slice(1);
  const campaign_id = ent.campaigns[0] || null;
  if (!owner_id && campaign_id) owner_id = (m.campaigns.find((c) => c.id === campaign_id) || {}).owner_id || null;
  return { title: title || 'Follow-up action', owner_id, campaign_id, due_date: due || addDays(today(), 7), priority };
}

H.task_create = (ctx) => {
  const { t, raw, m, state } = ctx;
  if (/\b(these|those|them|that|this|it|recommendations?|insights?|above|all of (them|these))\b/.test(t) && !/\bfor [a-z]+ to\b/.test(t)) {
    if (state.lastProposal && state.lastProposal.length) {
      return { text: `Here are the tasks I'd create from my last analysis:\n\n${proposalList(state.lastProposal, m)}\n\n**Create them?** (yes / no / "only 1 and 3")`, pending: { kind: 'tasks', tasks: state.lastProposal }, suggestions: ['Yes', 'Only 1', 'No'] };
    }
    const recs = recommendations(m).slice(0, 3);
    const tasks = recs.flatMap((r) => r.tasks.slice(0, 1));
    return { text: `I'll base them on the top recommendations:\n\n${proposalList(tasks, m)}\n\n**Create them?** (yes / no / "only 2")`, pending: { kind: 'tasks', tasks }, suggestions: ['Yes', 'No'] };
  }
  const task = parseTaskText(raw, ctx);
  if (task.title.length < 4) return { text: 'What should the task say? e.g. _"Create a task for Meera to onboard 5 new partner colleges by 15 Dec"_.' };
  return { text: `I'll create this task:\n\n${proposalList([task], m)}\n\n**Confirm?** (yes / no — or tell me what to change)`, pending: { kind: 'tasks', tasks: [task] }, suggestions: ['Yes', 'No'] };
};

H.task_update = (ctx) => {
  const { t, ent, m } = ctx;
  const id = ent.taskIds[0];
  if (!id) return { text: 'Which task? Use its number, e.g. _"mark task 3 as done"_. Say "show my tasks" to see numbers.' };
  const task = ws.getTask(id);
  if (!task) return { text: `I can't find task #${id}. Say "show all tasks" to see existing ones.` };
  const patch = {};
  if (/\b(done|complete\w*|finished|close)\b/.test(t)) patch.status = 'done';
  else if (/\bin[- ]progress|start\w*\b/.test(t)) patch.status = 'in_progress';
  else if (/\bblock\w*\b/.test(t)) patch.status = 'blocked';
  else if (/\b(to ?do|reopen)\b/.test(t)) patch.status = 'todo';
  if (/\b(critical)\b/.test(t)) patch.priority = 'critical'; else if (/\bhigh priority|urgent\b/.test(t)) patch.priority = 'high'; else if (/\blow priority\b/.test(t)) patch.priority = 'low';
  if (ent.owners.length && /\b(assign|owner|reassign|give)\b/.test(t)) patch.owner_id = ent.owners[0];
  const dm = /\b(?:due|deadline|by|to)\s+(\d{1,2}\s*[a-z]+|[a-z]+\s+\d{1,2}|\d{4}-\d{2}-\d{2})/.exec(t);
  if (dm && /\b(due|deadline|date|move|push|extend|postpone)\b/.test(t)) { const d = nlu.parseOneDate(dm[1], +today().slice(0, 4)); if (d) patch.due_date = d < today() ? addDays(d, 365) : d; }
  if (!Object.keys(patch).length) return { text: `What should change on task #${id} "${task.title}"? I can set status (todo / in progress / blocked / done), priority, owner or due date.` };
  const desc = Object.entries(patch).map(([k, v]) => `${k.replace('_id', '')} → **${k === 'owner_id' ? ws.listOwners().find((o) => o.id === v).name : v}**`).join(', ');
  void m;
  return { text: `Update task #${id} "${task.title}": ${desc}. **Confirm?**`, pending: { kind: 'task_update', id, patch }, suggestions: ['Yes', 'No'] };
};

H.confirm = (ctx) => {
  const { state, ent, m } = ctx;
  const p = state.pending;
  if (!p) return { text: 'There is nothing pending to confirm.' };
  if (p.kind === 'task_update') {
    const t = ws.updateTask(p.id, p.patch, 'assistant');
    return { text: `✅ Updated task #${t.id} "${t.title}" — status ${t.status}, owner ${t.owner_name || '—'}, due ${t.due_date || '—'}.`, clearPending: true, changed: true, suggestions: ['Show open tasks'] };
  }
  let tasks = p.tasks;
  if (ent.selection) {
    tasks = p.byRec ? tasks.filter((x) => ent.selection.includes(x.rec)) : tasks.filter((_, i) => ent.selection.includes(i + 1));
    if (!tasks.length) tasks = p.tasks.filter((_, i) => ent.selection.includes(i + 1));
  }
  const safe = tasks.map((x) => ({
    title: x.title, description: x.description, kpi: x.kpi, action_items: Array.isArray(x.action_items) ? x.action_items.slice(0, 20) : undefined,
    campaign_id: ws.getCampaign(x.campaign_id) ? x.campaign_id : null, owner_id: x.owner_id && ws.listOwners().some((o) => o.id === x.owner_id) ? x.owner_id : null,
    due_date: ws.isDate(x.due_date) ? x.due_date : null, priority: ws.PRIORITIES.includes(x.priority) ? x.priority : 'medium', source: 'assistant',
  }));
  const res = ws.createTasks(safe, 'assistant', { dedupe: true });
  const fresh = res.filter((x) => !x.existing); const dup = res.filter((x) => x.existing);
  const rows = res.map((x) => [x.id, x.title + (x.existing ? ' _(already on board)_' : ''), x.owner_name || '—', x.due_date || '—', x.priority]);
  return { text: `✅ Created ${fresh.length} task(s)${dup.length ? `; ${dup.length} already existed as open tasks, so I did not duplicate them` : ''}:\n\n${table(['#', 'Task', 'Owner', 'Due', 'Priority'], rows)}\n\nThey're on the **Execution** board and linked to their campaigns' analytics.`, clearPending: true, changed: fresh.length > 0, suggestions: ['Show open tasks', 'What else should we do?'] };
};

H.reject = () => ({ text: 'No problem — nothing was created or changed.', clearPending: true, suggestions: ['What should we do next?'] });

H.method = (ctx) => {
  const { m } = ctx;
  const rep = JSON.parse((db.prepare("SELECT value FROM meta WHERE key='import_report'").get() || { value: '{}' }).value);
  return {
    text: `**How the numbers are calculated**\n
- **Snapshot:** a selected date = end of that day IST. Registration status = the latest history version at or before it; nothing later leaks in.
- **Counts toward targets:** only \`person_type = external\`. Excluded right now: ${n0(m.totals.excluded_people)} internal/staff/test people and ${n0(m.totals.excluded_admissions)} of their admissions.
- **Verified visitor:** a distinct external person with ≥1 check-in where \`result = admitted\` **and** \`verification = verified\`. Repeat entries and second-day visits are counted once.
- **Deduplication:** identical source IDs from import retries are dropped — ${Object.entries(rep).filter(([, v]) => v.duplicates).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v.duplicates}`).join(', ') || 'none'}.
- **Spend:** net INR (debits − credits) on the posting date, including manual entries added in this app. Credits so far: ${m.totals.credits.map((c) => `${c.campaign} ${inr(c.amount)} on ${c.date}`).join('; ') || 'none'}.
- **Attribution:** first-touch campaign (verified: registration and check-in campaign always match it). Walk-ins have no campaign and are excluded from campaign CPV.
- **CPV** = campaign net spend ÷ its verified visitors · **CPR** = spend ÷ registrations · **Show rate** = visitors ÷ registrations.
- **Decision rules:** CUT if cost index ≥ 1.75× blended (or ≥ 1.4× with high opt-outs); SCALE if ≤ 0.85× with average-or-better show rate; FIX if > 1.15× or show rate 5pt+ below average; LEARN if < 30 registrations. Pre-event the rules use CPR and confirmation rate instead of CPV and show rate.
- **Anonymous counts** (impressions, reach, sessions, registration starts) are never treated as unique people.`,
    suggestions: ['How are we doing vs target?'],
  };
};

H.unanswerable = (ctx) => {
  const u = ctx.ent.unanswerable;
  return {
    text: `**The dataset can't answer that.** It has no data on ${u.map((x) => x.what).join(' or ')}. ${u.map((x) => x.why).join(' ')}\n\n**Closest thing I *can* tell you:** ${closestProxy(u[0].what, ctx.m)}\n\nTo answer this properly, add the missing field to registration (e.g. a college/year dropdown) or run a post-event survey — I can create a task for that.`,
    pending: { kind: 'tasks', tasks: [{ title: `Add data capture for ${u[0].what}`, priority: 'low', due_date: addDays(today(), 14), kpi: '≥90% of new registrations carry the field', action_items: ['Add field to the registration form', 'Backfill via post-event survey', 'Expose it as a dashboard dimension'] }] },
    suggestions: ['Yes, create that task', 'No'],
  };
};
function closestProxy(what, m) {
  if (/college/.test(what)) { const c = m.campaigns.find((x) => x.id === 'C04'); return c ? `the College Partnerships campaign as a whole: ${n0(c.visitors)} verified visitors at ${inr(c.cpv)} CPV and ${pct(c.show_rate)} show rate — the most efficient large channel.` : 'campaign-level performance.'; }
  if (/revenue|roi/.test(what)) return `cost-side efficiency: ${inr(m.totals.spend)} net spend, ${inr(m.blended.cpv)} per verified visitor.`;
  if (/satisf/.test(what)) return `${n0(m.totals.both_days)} visitors came back on day 2 — a behavioural proxy for satisfaction.`;
  return 'campaign-, funnel- and day-level performance, which I can break down in detail.';
}

H.fallback = (ctx) => ({
  text: `I'm not sure how to answer that from the data. I can measure, compare, diagnose, simulate budget moves and manage tasks — for example:\n- "Why did we miss the registration target?"\n- "Compare college partnerships vs creators"\n- "What if we cut Paid Social by 50%?"\n- "Create a task for Dev to launch referral rewards by 10 Dec"`,
  suggestions: ['How are we doing vs target?', 'What should we do next?', 'Help'],
});

// ---------------- router ----------------
function route(intents, ent, state) {
  if (!intents.length) return ent.metrics.length || ent.campaigns.length ? (ent.campaigns.length === 1 && !ent.metrics.length ? 'campaign' : 'metric') : null;
  let top = intents[0].name;
  if (top === 'followup') {
    top = state.lastIntent || 'overview';
    if (ent.campaigns.length && !['metric', 'compare', 'diagnose', 'campaign', 'recommend', 'whatif'].includes(top)) top = 'campaign';
    if (top === 'recommend' && ent.campaigns.length) top = 'campaign';
    if (top === 'compare' && ent.campaigns.length === 1) ent.campaigns = [...new Set([...(state.lastCampaigns || []), ...ent.campaigns])];
  }
  if (top === 'overview' && ent.metrics.length && intents.some((i) => i.name === 'metric')) top = 'metric';
  if (top === 'rank' && ent.campaigns.length === 1 && intents.some((i) => i.name === 'campaign')) top = 'campaign';
  if (top === 'metric' && ent.campaigns.length >= 2 && intents.some((i) => i.name === 'compare')) top = 'compare';
  return top;
}

function contextForLLM(m) {
  return {
    as_of: m.as_of, phase: m.phase, event: m.event, target: m.target, totals: { ...m.totals, credits: undefined }, rates: m.rates, blended: m.blended, gap: m.gap,
    bottleneck: m.bottleneck, stages: m.stages, projection: m.projection, ops: { ...m.ops, hourly: undefined }, engagement: m.engagement,
    campaigns: m.campaigns.map((c) => ({ id: c.id, name: c.name, owner: c.owner, status: c.status, spend: c.spend, identified: c.identified, registrations: c.registrations, confirmed: c.confirmed, cancelled: c.cancelled, waitlisted: c.waitlisted, visitors: c.visitors, reg_rate: c.reg_rate, show_rate: c.show_rate, cpr: c.cpr, cpv: c.cpv, ctr: c.ctr, opt_out_rate: c.opt_out_rate, decision: c.decision, reasons: c.reasons })),
    insights: m.insights, recommendations: recommendations(m).map((r) => ({ rank: r.rank, title: r.title, impact: r.impact, kpi: r.kpi })),
    tasks: ws.listTasks().map((t) => ({ id: t.id, title: t.title, campaign: t.campaign_name, owner: t.owner_name, due: t.due_date, status: t.status, overdue: t.overdue })),
    owners: ws.listOwners().map((o) => ({ id: o.id, name: o.name })),
  };
}

async function chat(cid, message, { asOf } = {}) {
  const raw = String(message || '').slice(0, 2000);
  const state = loadState(cid);
  record(cid, 'user', raw);
  const d = metrics.load();
  const baseAsOf = asOf || state.asOf || metrics.defaultAsOf();
  const nluCtx = { campaigns: d.campaigns, owners: d.owners, addDays, asOf: baseAsOf, eventStart: d.event.starts_at.slice(0, 10), eventEnd: d.event.ends_at.slice(0, 10) };
  const ent = nlu.extract(raw, nluCtx);
  const intents = nlu.classify(ent.t, ent, state);
  const isTaskIntent = intents.length && intents[0].name.startsWith('task');
  let snap = baseAsOf;
  if (ent.dates.asOf && !isTaskIntent) snap = ent.dates.asOf < d.event.history_start ? d.event.history_start : ent.dates.asOf > d.event.history_end ? d.event.history_end : ent.dates.asOf;
  const m = metrics.compute(snap);
  // follow-up: inherit entities when the user omits them
  const followup = intents.length && ['followup', 'diagnose'].includes(intents[0].name) && !ent.campaigns.length && /^\s*(and|what about|how about|same|why|now)\b/.test(ent.t);
  if (followup && intents[0].name === 'followup' && !ent.metrics.length && state.lastMetrics) ent.metrics = state.lastMetrics.map(metaOf);
  if (intents.length && intents[0].name === 'followup' && !ent.dates.range && state.lastRange && !ent.campaigns.length) ent.dates.range = state.lastRange;

  let intent = ent.unanswerable.length && !(intents[0] && ['confirm', 'reject', 'task_create', 'task_update', 'task_list'].includes(intents[0].name)) ? 'unanswerable' : route(intents, ent, state);
  if (ent.dates.asOf && (ent.dates.asOf < d.event.history_start || ent.dates.asOf > d.event.history_end) && !isTaskIntent && intent !== 'confirm') {
    var rangeNote = `_Note: data covers ${d.event.history_start} → ${d.event.history_end}; I used ${snap} instead of ${ent.dates.asOf}._\n\n`;
  }
  const ctx = { raw, t: ent.t, ent, state, m, nluCtx };
  let out; let mode = 'engine';
  try {
    if (!intent && llm.enabled()) {
      const r = await llm.answer(raw, contextForLLM(m), history(cid, 8));
      if (r) { out = { text: r.text, pending: r.tasks && r.tasks.length ? { kind: 'tasks', tasks: r.tasks } : null }; mode = 'gemini'; if (out.pending) out.text += `\n\n${proposalList(out.pending.tasks, m)}\n\n**Create ${out.pending.tasks.length > 1 ? 'these tasks' : 'this task'}?** (yes / no)`; }
    }
    if (!out) out = (H[intent] || H.fallback)(ctx);
    if (!intent && llm.enabled() && mode !== 'gemini') out.text = `_The Gemini assistant is busy or unreachable right now, so here is the built-in analyst. Try again in a minute for open-ended questions._\n\n${out.text}`;
  } catch (e) {
    out = { text: `⚠️ I hit an error while answering: ${e.message}. Please rephrase or try a simpler question.` };
  }
  if (intent === 'unanswerable' && llm.enabled()) mode = 'engine';
  if (typeof rangeNote !== 'undefined') out.text = rangeNote + out.text;
  if (!out.pending && state.pending && !out.clearPending && !['confirm', 'reject'].includes(intent)) out.text += '\n\n_(Earlier proposal discarded — ask again if you still want it.)_';

  const ns = { ...state, asOf: asOf || state.asOf, lastIntent: ['confirm', 'reject', 'help', 'greet', 'smalltalk', 'fallback', null].includes(intent) ? state.lastIntent : intent === 'followup' ? state.lastIntent : intent };
  if (out.keepCampaigns || ent.campaigns.length) ns.lastCampaigns = out.keepCampaigns || ent.campaigns;
  if (out.keepMetrics) ns.lastMetrics = out.keepMetrics;
  ns.lastRange = out.keepRange || (ent.dates.range ? ent.dates.range : intent === 'followup' ? state.lastRange : null);
  ns.pending = out.pending || null;
  if (out.pending && out.pending.kind === 'tasks') ns.lastProposal = out.pending.tasks;
  saveState(cid, ns);
  const payload = { intent: intent || (mode === 'gemini' ? 'open_question' : 'fallback'), mode, as_of: m.as_of, suggestions: out.suggestions || [], pending: !!out.pending, changed: !!out.changed };
  record(cid, 'assistant', out.text, payload);
  return { reply: out.text, ...payload };
}

module.exports = { chat, history, clear, contextForLLM };
