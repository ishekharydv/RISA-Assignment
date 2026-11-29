/* CampusFest Growth Command Center — single-page app (no build step). */
'use strict';

// ---------------- utilities ----------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n0 = (x) => (x === null || x === undefined || Number.isNaN(x) ? '—' : Math.round(x).toLocaleString('en-IN'));
const inr = (x) => (x === null || x === undefined || Number.isNaN(x) ? '—' : (x < 0 ? '−₹' : '₹') + Math.abs(Math.round(x)).toLocaleString('en-IN'));
const pct = (x, d = 1) => (x === null || x === undefined || Number.isNaN(x) ? '—' : (x * 100).toFixed(d) + '%');
const todayIst = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const DECISION_HELP = {
  SCALE: 'Cost ≤ 0.85× blended and quality at/above average — add budget in steps',
  MAINTAIN: 'Near-average efficiency — keep, optimise, no new money',
  FIX: 'Expensive or weak quality — run one controlled fix before deciding',
  CUT: 'Cost ≥ 1.75× blended (or ≥ 1.4× with high opt-outs) — cut budget hard',
  LEARN: 'Fewer than 30 registrations — not enough evidence',
  STOPPED: 'Campaign status is stopped',
};
const STATUS_LABEL = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done' };

const HIST = { start: '2025-01-15', end: '2025-04-20' };
const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const clampDate = (s) => (!isIsoDate(s) ? HIST.end : s < HIST.start ? HIST.start : s > HIST.end ? HIST.end : s);
// Same normalisation as the server's duplicate check.
const normTitle = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9₹]+/g, ' ').trim();
const hasOpenTask = (title, campaignId) => S.tasks.some((t) => t.status !== 'done' && (t.campaign_id || '') === (campaignId || '') && normTitle(t.title) === normTitle(title));

const TASK_STORE_KEY = 'cf_tasks_workspace_v1';
function getSavedTaskWorkspace() {
  try {
    const raw = localStorage.getItem(TASK_STORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && Array.isArray(parsed.tasks) && Array.isArray(parsed.action_items) ? parsed : null;
  } catch { return null; }
}
function saveTaskWorkspace(snap) {
  if (snap && Array.isArray(snap.tasks) && Array.isArray(snap.action_items)) {
    try { localStorage.setItem(TASK_STORE_KEY, JSON.stringify(snap)); } catch {}
  }
}

async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const trackWorkspace = method !== 'GET' && (path.startsWith('/api/tasks') || path.startsWith('/api/items') || path === '/api/chat');
  const headers = { 'Content-Type': 'application/json', ...(trackWorkspace ? { 'X-With-Workspace': '1' } : {}), ...(opts.headers || {}) };
  let payload = opts.body;
  if (trackWorkspace && method !== 'DELETE') {
    const saved = getSavedTaskWorkspace();
    if (saved) payload = { ...(payload && typeof payload === 'object' ? payload : {}), _sync: saved };
  }
  let res;
  try { res = await fetch(path, { ...opts, headers, body: payload ? JSON.stringify(payload) : undefined }); }
  catch { throw new Error('Cannot reach the server — is it still running?'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 && !opts._retried && (path.startsWith('/api/tasks/') || path.startsWith('/api/items/'))) {
    const saved = getSavedTaskWorkspace();
    if (saved) {
      await fetch('/api/workspace/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(saved) }).catch(() => {});
      return api(path, { ...opts, _retried: true });
    }
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  if (data && data._workspace !== undefined && Object.prototype.hasOwnProperty.call(data, 'data')) {
    saveTaskWorkspace(data._workspace);
    return data.data;
  }
  if (path === '/api/admin/reimport' && opts.body && opts.body.reset) {
    try { localStorage.removeItem(TASK_STORE_KEY); } catch {}
  }
  return data;
}
function toast(msg, err) {
  const el = document.createElement('div'); el.className = 'toast' + (err ? ' err' : ''); el.textContent = msg;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), err ? 5000 : 2600);
}
const pill = (cls, text, title) => `<span class="pill ${esc(cls)}" ${title ? `title="${esc(title)}"` : ''}>${esc(text ?? cls)}</span>`;
function bar(ratio, cls = '') { const w = Math.max(0, Math.min(1, ratio || 0)) * 100; return `<div class="bar ${cls}"><i style="width:${w}%"></i></div>`; }

// Minimal, safe markdown renderer for chatbot replies (escape first, then format).
function md(src) {
  const lines = String(src).split('\n'); const out = []; let i = 0;
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*]+)\*(?!\w)/g, '$1<i>$2</i>').replace(/(^|[\s(])_([^_]+)_(?=[\s.,;:)!?]|$)/g, '$1<i>$2</i>');
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const row = (x) => x.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = row(l); i += 2; const body = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]));
      out.push(`<table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^\s*[-*] /.test(l)) { const items = []; while (i < lines.length && /^\s*[-*] /.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*] /, '')); out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`); continue; }
    if (/^\s*\d+\. /.test(l)) { const items = []; while (i < lines.length && /^\s*\d+\. /.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\. /, '')); out.push(`<ol>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ol>`); continue; }
    if (/^---+\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
    if (/^#{1,4} /.test(l)) { out.push(`<p><b>${inline(l.replace(/^#+ /, ''))}</b></p>`); i++; continue; }
    if (!l.trim()) { i++; continue; }
    const para = []; while (i < lines.length && lines[i].trim() && !/^\s*(\||[-*] |\d+\. |---)/.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
  }
  return `<div class="md">${out.join('')}</div>`;
}

// ---------------- state ----------------
const S = {
  asOf: clampDate(localStorage.getItem('asOf')),
  view: 'overview', m: null, owners: [], tasks: [], charts: [],
  taskFilter: { owner: '', campaign: '', q: '' },
  sim: { moves: [{ from: 'C02', to: 'C04', amount: 30000 }], diminishing: 1.3 },
};
function destroyCharts() { S.charts.forEach((c) => c.destroy()); S.charts = []; }
function chart(canvas, cfg) {
  if (!window.Chart) return;
  cfg.options = Object.assign({ responsive: true, maintainAspectRatio: false, animation: { duration: 250 }, plugins: { legend: { labels: { boxWidth: 12, font: { size: 11 } } } } }, cfg.options || {});
  S.charts.push(new Chart(canvas, cfg));
}

async function loadCore() {
  const saved = getSavedTaskWorkspace();
  const tasksPromise = saved
    ? api('/api/workspace/tasks', { method: 'POST', body: saved }).then((r) => r.tasks).catch(() => api('/api/tasks'))
    : api('/api/tasks').then(async (list) => {
        api('/api/workspace/tasks').then(saveTaskWorkspace).catch(() => {});
        return list;
      });
  const [m, owners, tasks] = await Promise.all([api(`/api/metrics?asOf=${S.asOf}`), api('/api/owners'), tasksPromise]);
  S.m = m; S.owners = owners; S.tasks = tasks;
  const open = tasks.filter((t) => t.status !== 'done').length, overdue = tasks.filter((t) => t.overdue).length;
  const tc = $('#taskCount'); tc.textContent = overdue ? `${open} · ${overdue}!` : open; tc.classList.toggle('alert', overdue > 0);
  $('#phasePill').textContent = `${m.phase} · ${m.target.version.replace('Attendee ', '')}`;
  $$('#presets button').forEach((b) => b.classList.toggle('on', b.dataset.d === S.asOf));
}

const VIEWS = {};
const TITLES = { overview: 'Overview', campaigns: 'Campaigns', diagnose: 'Diagnose', plan: 'Recommendations', simulate: 'What-if simulator', tasks: 'Execution board', activity: 'Activity & data' };
let renderSeq = 0;
async function render() {
  const v = (location.hash.replace('#/', '') || 'overview').split('?')[0];
  S.view = Object.prototype.hasOwnProperty.call(VIEWS, v) ? v : 'overview';
  $$('#nav a').forEach((a) => { const on = a.dataset.view === S.view; a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  $('#viewTitle').textContent = TITLES[S.view];
  closeNav();
  // Rapid navigation / snapshot changes can resolve out of order; only the latest render may paint.
  const seq = ++renderSeq;
  try {
    await loadCore();
    if (seq !== renderSeq) return;
    destroyCharts();
    const fresh = $('#view').cloneNode(false); $('#view').replaceWith(fresh); // drops listeners left by the previous view
    await VIEWS[S.view](fresh);
  } catch (e) {
    if (seq === renderSeq) $('#view').innerHTML = `<div class="card"><b class="bad">Could not load data:</b> ${esc(e.message)} <button class="btn sm" id="retry">Retry</button></div>`;
    const r = $('#retry'); if (r) r.onclick = render;
  }
}
async function refresh() { await render(); }

// ---------------- Overview ----------------
VIEWS.overview = async (el) => {
  const m = S.m; const T = m.totals; const t = m.target; const pre = m.phase === 'pre-event';
  const kpi = (label, value, goal, sub, opts = {}) => {
    const r = goal ? value / goal : null;
    const cls = opts.lowerBetter ? (r <= 1 ? 'good' : 'bad') : r === null ? '' : r >= 1 ? 'good' : r >= 0.9 ? 'warn' : 'bad';
    return `<div class="card kpi"><div class="label"><span>${label}</span>${goal ? `<span>${pct(r, 0)} of goal</span>` : ''}</div>
      <div class="value">${opts.fmt ? opts.fmt(value) : n0(value)}</div><div class="sub">${sub}</div>${goal ? bar(r, cls) : ''}</div>`;
  };
  const costLabel = pre ? 'Cost per registration' : 'Cost per verified visitor';
  const cost = pre ? m.blended.cpr : m.blended.cpv;
  el.innerHTML = `
    <div class="grid g5">
      ${kpi('Identified external people', T.identified, t.identified_goal, `Goal ${n0(t.identified_goal)} · ${n0(T.walk_ins_identified)} walk-ins`)}
      ${kpi('Registrations', T.registrations, t.registration_goal, `Goal ${n0(t.registration_goal)} · ${n0(T.confirmed)} confirmed · ${n0(T.cancelled)} cancelled`)}
      ${kpi('Unique verified visitors', T.visitors, t.visitor_goal, pre ? `Projected ≈ ${n0(m.projection.projected_visitors)} at event` : `Goal ${n0(t.visitor_goal)} · ${n0(T.both_days)} came both days`)}
      ${kpi('Net spend', T.spend, t.budget, `Budget ${inr(t.budget)} · ${inr(m.gap.budget_left)} left`, { fmt: inr, lowerBetter: true })}
      ${kpi(costLabel, cost, null, pre ? `Reg. rate ${pct(m.rates.reg_rate)} of identified` : `Show rate ${pct(m.rates.show_rate)} · CPR ${inr(m.blended.cpr)}`, { fmt: inr })}
    </div>
    <div class="grid g-2-1">
      <div class="card">
        <div class="card-head"><h3>Cumulative progress vs goal</h3><span class="spacer small muted">dashed = ${esc(t.version)} goals</span></div>
        <div class="chart-box tall"><canvas id="cumChart"></canvas></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Key insights</h3><span class="spacer"></span><button class="btn sm" data-ask="Why did we miss the target?">Ask why ✦</button></div>
        <div class="stack">${m.insights.map((i) => `<div class="insight ${esc(i.severity)}"><div><b>${esc(i.title)}</b>${esc(i.text)}</div></div>`).join('')}</div>
      </div>
    </div>
    ${pre ? `<div class="card"><div class="card-head"><h3>Projection to event day</h3><span class="pill warn">${m.projection.days_to_event} days to go</span></div>
      <div class="grid g4">
        <div><h4>14-day pace</h4><div class="big-result">${m.projection.reg_pace_14d}/day</div><div class="muted small">need ${m.projection.required_daily_regs ?? '—'}/day</div></div>
        <div><h4>Projected registrations</h4><div class="big-result ${m.projection.projected_registrations < t.registration_goal ? 'bad' : 'good'}">${n0(m.projection.projected_registrations)}</div><div class="muted small">goal ${n0(t.registration_goal)}</div></div>
        <div><h4>Projected visitors</h4><div class="big-result">${n0(m.projection.projected_visitors)}</div><div class="muted small">at ${pct(m.projection.show_rate_assumption)} plan show rate</div></div>
        <div><h4>Budget pacing</h4><div class="big-result">${pct(m.projection.budget_pacing, 0)}</div><div class="muted small">of budget used vs ${pct(m.projection.time_elapsed, 0)} of runway</div></div>
      </div><p class="note">${esc(m.projection.show_rate_source)}.</p></div>` : ''}
    <div class="grid g2">
      <div class="card">
        <div class="card-head"><h3>Funnel</h3><span class="spacer small muted">red line = goal</span></div>
        ${funnelHtml(m)}
        <p class="note" style="margin-top:10px">Striped rows are anonymous platform counts (not people). The person-level funnel starts at “identified”. Biggest gap vs plan: <b>${esc(m.bottleneck ? m.bottleneck.stage : '—')}</b>.</p>
      </div>
      <div class="card">
        <div class="card-head"><h3>Campaign decisions</h3><span class="spacer"></span><a class="btn sm" href="#/campaigns">All campaigns →</a></div>
        <div class="table-wrap"><table class="t"><thead><tr><th>Campaign</th><th class="num">Spend</th><th class="num">${pre ? 'CPR' : 'CPV'}</th><th class="num">${pre ? 'Confirm' : 'Show rate'}</th><th>Decision</th></tr></thead><tbody>
          ${[...m.campaigns].sort((a, b) => b.spend - a.spend).map((c) => `<tr class="click" data-camp="${c.id}"><td>${esc(c.name)} <span class="muted small">${esc(c.owner || '')}</span></td><td class="num">${inr(c.spend)}</td><td class="num">${inr(pre ? c.cpr : c.cpv)}</td><td class="num">${pct(pre ? c.confirm_rate : c.show_rate)}</td><td>${pill(c.decision, c.decision, DECISION_HELP[c.decision])}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
    </div>`;
  const s = m.series; const goalLine = (g) => s.map(() => g);
  chart($('#cumChart'), {
    type: 'line',
    data: { labels: s.map((d) => d.date.slice(5)), datasets: [
      { label: 'Identified', data: s.map((d) => d.cum_identified), borderColor: '#94a3b8', backgroundColor: '#94a3b8', pointRadius: 0, borderWidth: 2 },
      { label: 'Registrations', data: s.map((d) => d.cum_registrations), borderColor: '#4f46e5', backgroundColor: '#4f46e5', pointRadius: 0, borderWidth: 2.5 },
      { label: 'Verified visitors', data: s.map((d) => d.cum_visitors), borderColor: '#059669', backgroundColor: '#059669', pointRadius: 0, borderWidth: 2.5, stepped: true },
      { label: 'Registration goal', data: goalLine(t.registration_goal), borderColor: '#4f46e5', borderDash: [6, 4], pointRadius: 0, borderWidth: 1 },
      { label: 'Visitor goal', data: goalLine(t.visitor_goal), borderColor: '#059669', borderDash: [6, 4], pointRadius: 0, borderWidth: 1 },
      { label: 'Net spend (₹, right axis)', data: s.map((d) => d.cum_spend), borderColor: '#f59e0b', backgroundColor: 'rgba(245,158,11,.08)', fill: true, pointRadius: 0, borderWidth: 1.5, yAxisID: 'y2' },
    ] },
    options: { interaction: { mode: 'index', intersect: false }, scales: { x: { ticks: { maxTicksLimit: 12 } }, y: { beginAtZero: true, title: { display: true, text: 'people' } }, y2: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { callback: (v) => '₹' + v / 1000 + 'k' } } } },
  });
  bindCommon(el);
};

function funnelHtml(m) {
  const T = m.totals; const t = m.target;
  const steps = [
    ['Impressions', T.impressions, null, true], ['Clicks', T.clicks, null, true], ['Landing sessions', T.sessions, null, true], ['Registration starts', T.reg_starts, null, true],
    ['Identified people', T.identified, t.identified_goal], ['Registrations', T.registrations, t.registration_goal], ['Confirmed (latest)', T.confirmed, null], ['Verified visitors', T.visitors, t.visitor_goal],
  ];
  const personMax = Math.max(T.identified, t.identified_goal, 1);
  return `<div class="funnel">${steps.map(([label, v, goal, anon], i) => {
    const max = anon ? Math.max(T.impressions, 1) : personMax;
    const lmax = Math.log10(Math.max(10, max));
    const w = Math.min(100, anon ? Math.max(4, Math.log10(Math.max(1, v || 0)) / lmax * 100) : ((v || 0) / max) * 100);
    const prev = i > 0 ? steps[i - 1][1] : null;
    const conv = prev && i !== 4 ? pct(v / prev) : '';
    return `<div class="step"><span>${label}</span><div class="track"><div class="fill ${anon ? 'anon' : ''}" style="width:${w}%"></div>${goal ? `<div class="goal" style="left:${Math.min(99.5, (goal / max) * 100)}%" title="Goal ${n0(goal)}"></div>` : ''}<span class="val ${anon || w < 25 ? 'dark' : ''}">${n0(v)}</span></div><span class="small muted right">${conv ? conv + ' of prev' : anon ? 'anonymous' : ''}${goal ? ` · ${pct(v / goal, 0)} of goal` : ''}</span></div>`;
  }).join('')}</div>`;
}

// ---------------- Campaigns ----------------
VIEWS.campaigns = async (el) => {
  const m = S.m; const pre = m.phase === 'pre-event'; const B = m.blended;
  const heat = (v, avg, lowerBetter) => (v === null || avg === null || v === undefined ? '' : (lowerBetter ? v < avg * 0.85 : v > avg * 1.05) ? 'heat-good' : (lowerBetter ? v > avg * 1.4 : v < avg * 0.9) ? 'heat-bad' : '');
  const rows = [...m.campaigns].sort((a, b) => (a.cost_index ?? 9) - (b.cost_index ?? 9));
  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h3>Campaign performance & decisions</h3><span class="muted small">sorted by cost index (${pre ? 'CPR' : 'CPV'} ÷ blended) · click a row to edit, log spend or add tasks</span><span class="spacer"></span>
        <button class="btn" id="newCampaign">+ New campaign</button></div>
      <div class="table-wrap"><table class="t"><thead><tr>
        <th>Campaign</th><th>Owner</th><th>Status</th><th class="num">Spend</th><th class="num">Identified</th><th class="num">Regs</th><th class="num">Visitors</th>
        <th class="num">Reg. rate</th><th class="num">Show rate</th><th class="num">Opt-out</th><th class="num">CPR</th><th class="num">CPV</th><th class="num">Index</th><th>Decision</th><th class="num">Tasks</th></tr></thead><tbody>
        ${rows.map((c) => `<tr class="click" data-camp="${c.id}">
          <td><b>${esc(c.name)}</b><div class="small muted">${esc(c.id)} · ${esc(c.channel || '')}</div></td><td>${esc(c.owner || '—')}</td><td>${pill(c.status)}</td>
          <td class="num">${inr(c.spend)}</td><td class="num">${n0(c.identified)}</td><td class="num">${n0(c.registrations)}</td><td class="num">${n0(c.visitors)}</td>
          <td class="num ${heat(c.reg_rate, B.reg_rate)}">${pct(c.reg_rate)}</td><td class="num ${pre ? '' : heat(c.show_rate, B.show_rate)}">${pct(c.show_rate)}</td>
          <td class="num ${heat(c.opt_out_rate, B.opt_out_rate, true)}">${pct(c.opt_out_rate)}</td><td class="num ${heat(c.cpr, B.cpr, true)}">${inr(c.cpr)}</td><td class="num ${heat(c.cpv, B.cpv, true)}">${inr(c.cpv)}</td>
          <td class="num">${c.cost_index ?? '—'}</td><td>${pill(c.decision, c.decision + (c.decision_override ? ' ✎' : ''), DECISION_HELP[c.decision])}<div class="small muted" style="max-width:260px">${esc(c.reasons.join(' '))}</div></td><td class="num">${c.open_tasks || ''}</td></tr>`).join('')}
        <tr class="total"><td>All campaigns</td><td></td><td></td><td class="num">${inr(m.totals.spend)}</td><td class="num">${n0(m.totals.identified_campaign)}</td><td class="num">${n0(m.totals.registrations)}</td><td class="num">${n0(m.totals.visitors_attributed)}</td>
          <td class="num">${pct(B.reg_rate)}</td><td class="num">${pct(B.show_rate)}</td><td class="num">${pct(B.opt_out_rate)}</td><td class="num">${inr(B.cpr)}</td><td class="num">${inr(B.cpv)}</td><td class="num">1.00</td><td></td><td></td></tr>
      </tbody></table></div>
      <p class="note" style="margin-top:10px">Green/red cells = clearly better/worse than the blended average. Visitors exclude ${n0(m.totals.visitors_walk_in)} unattributed walk-ins. Decision rules: ${Object.entries(DECISION_HELP).map(([k, v]) => `<b>${k}</b> ${esc(v)}`).join(' · ')}. ✎ = manual override.</p>
    </div>
    <div class="grid g2">
      <div class="card"><div class="card-head"><h3>Spend vs ${pre ? 'registrations' : 'verified visitors'}</h3></div><div class="chart-box"><canvas id="mixChart"></canvas></div></div>
      <div class="card"><div class="card-head"><h3>${pre ? 'Cost per registration' : 'Cost per verified visitor'} by campaign</h3></div><div class="chart-box"><canvas id="cpvChart"></canvas></div></div>
    </div>`;
  const sorted = [...m.campaigns].sort((a, b) => b.spend - a.spend);
  const tot = m.totals.spend || 1; const outTot = (pre ? m.totals.registrations : m.totals.visitors_attributed) || 1;
  chart($('#mixChart'), { type: 'bar', data: { labels: sorted.map((c) => c.name), datasets: [
    { label: '% of spend', data: sorted.map((c) => +(c.spend / tot * 100).toFixed(1)), backgroundColor: '#f59e0b' },
    { label: `% of ${pre ? 'registrations' : 'visitors'}`, data: sorted.map((c) => +((pre ? c.registrations : c.visitors) / outTot * 100).toFixed(1)), backgroundColor: '#4f46e5' }] },
    options: { scales: { y: { ticks: { callback: (v) => v + '%' } } } } });
  const cs = [...m.campaigns].filter((c) => (pre ? c.cpr : c.cpv)).sort((a, b) => (pre ? a.cpr - b.cpr : a.cpv - b.cpv));
  const colors = { SCALE: '#059669', MAINTAIN: '#2563eb', FIX: '#d97706', CUT: '#dc2626', LEARN: '#9ca3af', STOPPED: '#4b5563' };
  chart($('#cpvChart'), { type: 'bar', data: { labels: cs.map((c) => c.name), datasets: [{ label: pre ? 'CPR' : 'CPV', data: cs.map((c) => (pre ? c.cpr : c.cpv)), backgroundColor: cs.map((c) => colors[c.decision]) }] },
    options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { ticks: { callback: (v) => '₹' + v } } } } });
  $('#newCampaign').onclick = () => campaignModal(null);
  bindCommon(el);
};

async function campaignModal(id) {
  const m = S.m; const c = id ? m.campaigns.find((x) => x.id === id) : null;
  const [entries, recs] = id ? await Promise.all([api(`/api/campaigns/${id}/entries`), api(`/api/recommendations?asOf=${S.asOf}&campaign=${id}`)]) : [[], []];
  const tasks = id ? S.tasks.filter((t) => t.campaign_id === id) : [];
  const ownerOpts = (sel) => `<option value="">—</option>` + S.owners.map((o) => `<option value="${o.id}" ${o.id === sel ? 'selected' : ''}>${esc(o.name)}</option>`).join('');
  const manual = entries.filter((e) => e.origin === 'user');
  const body = `
    ${c ? `<div class="grid g4">
      <div><h4>Spend</h4><b>${inr(c.spend)}</b></div><div><h4>Regs → visitors</h4><b>${n0(c.registrations)} → ${n0(c.visitors)}</b></div>
      <div><h4>CPR / CPV</h4><b>${inr(c.cpr)} / ${inr(c.cpv)}</b></div><div><h4>Decision</h4>${pill(c.decision, c.decision, DECISION_HELP[c.decision])}</div></div>
      <div class="note">${esc(c.reasons.join(' '))}</div>` : ''}
    <div class="form-grid">
      <label class="field">Name<input type="text" name="name" value="${esc(c?.name || '')}" required></label>
      <label class="field">Channel<input type="text" name="channel" value="${esc(c?.channel || '')}"></label>
      <label class="field">Owner<select name="owner_id">${ownerOpts(c?.owner_id)}</select></label>
      <label class="field">Status<select name="status">${['active', 'paused', 'stopped', 'planned'].map((s) => `<option ${s === (c?.status || 'planned') ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      ${c ? `<label class="field">Decision override<select name="decision"><option value="">Automatic (${esc(c.decision_model)})</option>${['SCALE', 'MAINTAIN', 'FIX', 'CUT', 'LEARN'].map((d) => `<option ${d === c.decision_override ? 'selected' : ''}>${d}</option>`).join('')}</select></label>` : ''}
      <label class="field">Planned budget (₹)<input type="number" name="planned_budget" value="${c?.planned_budget ?? ''}" min="0" step="500"></label>
      <label class="field full">Audience<input type="text" name="audience" value="${esc(c?.audience || '')}"></label>
      <label class="field full">Objective<input type="text" name="objective" value="${esc(c?.objective || '')}"></label>
      <label class="field full">Notes<textarea name="notes">${esc(c?.notes || '')}</textarea></label>
    </div>
    ${c ? `<details ${manual.length ? 'open' : ''}><summary><b>Log spend / activity</b> — manual entries feed every metric immediately (${manual.length} so far)</summary>
      <div class="form-grid" style="margin-top:10px" id="entryForm">
        <label class="field">Date<input type="date" name="date" value="${S.asOf}" min="2025-01-15" max="2025-04-20"></label>
        <label class="field">Spend ₹ (negative = credit)<input type="number" name="spend" value="0" step="100"></label>
        <label class="field">Impressions<input type="number" name="impressions" value="0" min="0"></label>
        <label class="field">Clicks<input type="number" name="clicks" value="0" min="0"></label>
        <label class="field full">Note<input type="text" name="note" placeholder="e.g. Invoice #123 — extra boost"></label>
        <div class="full"><button class="btn" id="addEntry" type="button">+ Add entry</button></div>
      </div>
      ${manual.length ? `<div class="table-wrap" style="margin-top:8px"><table class="t"><thead><tr><th>Date</th><th class="num">Spend</th><th class="num">Impr.</th><th class="num">Clicks</th><th>Note</th><th></th></tr></thead><tbody>
        ${manual.map((e) => `<tr><td class="nowrap">${esc(e.date)}</td><td class="num">${inr(e.spend)}</td><td class="num">${n0(e.impressions)}</td><td class="num">${n0(e.clicks)}</td><td>${esc(e.note || '')}</td><td><button class="btn sm danger" data-del-entry="${esc(e.id)}">Delete</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    </details>
    <div><div class="row"><b>Tasks (${tasks.length})</b><span class="spacer"></span><button class="btn sm" id="campTask">+ Task</button>${recs.length ? `<button class="btn sm" id="campRecTasks">+ Recommended tasks</button>` : ''}</div>
      ${tasks.length ? `<div class="stack" style="margin-top:8px">${tasks.map((t) => `<div class="row small">${pill(t.status, STATUS_LABEL[t.status])} <a href="#" data-task="${t.id}">#${t.id} ${esc(t.title)}</a> <span class="muted">${esc(t.owner_name || '')} · due ${t.due_date || '—'}</span>${t.overdue ? pill('overdue', 'overdue') : ''}</div>`).join('')}</div>` : '<div class="muted small">No tasks yet.</div>'}
    </div>` : ''}`;
  const dlg = modal(c ? c.name : 'New campaign', body, [
    c && c.origin === 'user' ? { label: 'Delete', cls: 'danger', on: async () => { if (!confirm(`Delete campaign "${c.name}" and its manual entries? Linked tasks are kept but unlinked.`)) return false; await api(`/api/campaigns/${c.id}`, { method: 'DELETE' }); toast('Campaign deleted'); refresh(); } } : null,
    c ? { label: 'Ask AI ✦', on: () => { ask(`Why is ${c.name} ${['CUT', 'FIX'].includes(c.decision) ? 'underperforming' : 'performing like this'}?`); } } : null,
    { label: 'Cancel' },
    { label: c ? 'Save changes' : 'Create campaign', cls: 'primary', on: async (root) => {
      const b = formData(root, ['name', 'channel', 'owner_id', 'status', 'decision', 'planned_budget', 'audience', 'objective', 'notes']);
      b.name = b.name.trim();
      if (!b.name) { toast('Campaign name is required', true); $('[name=name]', root).focus(); return false; }
      if (b.planned_budget !== '' && !(Number(b.planned_budget) >= 0)) { toast('Planned budget must be 0 or more', true); return false; }
      if (b.status === 'stopped') b.decision = '';
      if (c) { await api(`/api/campaigns/${c.id}`, { method: 'PATCH', body: b }); toast('Campaign saved — metrics recalculated'); } else { const r = await api('/api/campaigns', { method: 'POST', body: b }); toast(`Created ${r.id}`); }
      refresh();
    } },
  ]);
  if (c) {
    const reopen = async () => { closeModal(); await refresh(); campaignModal(c.id); };
    const addBtn = $('#addEntry', dlg);
    addBtn.onclick = async () => {
      const b = formData($('#entryForm', dlg), ['date', 'spend', 'impressions', 'clicks', 'note']);
      const nums = ['spend', 'impressions', 'clicks'].map((k) => Number(b[k] || 0));
      if (!isIsoDate(b.date) || b.date < HIST.start || b.date > HIST.end) return toast(`Date must be between ${HIST.start} and ${HIST.end}`, true);
      if (nums.some((x) => !Number.isFinite(x))) return toast('Spend, impressions and clicks must be numbers', true);
      if (nums[1] < 0 || nums[2] < 0) return toast('Impressions and clicks cannot be negative', true);
      if (nums[2] > nums[1] && nums[1] > 0) return toast('Clicks cannot exceed impressions', true);
      if (nums.every((x) => x === 0)) return toast('Enter spend or at least one activity count', true);
      addBtn.disabled = true;
      try { await api(`/api/campaigns/${c.id}/entries`, { method: 'POST', body: b }); toast('Entry added — metrics recalculated'); await reopen(); } catch (e) { toast(e.message, true); addBtn.disabled = false; }
    };
    $$('[data-del-entry]', dlg).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this manual entry? Metrics will be recalculated.')) return;
      b.disabled = true;
      try { await api(`/api/entries/${encodeURIComponent(b.dataset.delEntry)}`, { method: 'DELETE' }); toast('Entry deleted'); await reopen(); } catch (e) { toast(e.message, true); b.disabled = false; }
    }));
    $('#campTask', dlg).onclick = () => { closeModal(); taskModal(null, { campaign_id: c.id, owner_id: c.owner_id }); };
    const rt = $('#campRecTasks', dlg);
    if (rt) {
      // Only drafts that belong to this campaign (or are generic) are pinned to it.
      const drafts = recs.flatMap((r) => r.tasks).filter((t) => !t.campaign_id || t.campaign_id === c.id).slice(0, 3).map((t) => ({ ...t, campaign_id: c.id, source: 'recommendation' }));
      if (!drafts.length) rt.remove();
      else if (drafts.every((d) => hasOpenTask(d.title, c.id))) { rt.textContent = '✓ Recommended tasks on board'; rt.disabled = true; }
      rt.onclick = async () => {
        rt.disabled = true;
        try {
          const res = await api('/api/tasks/bulk', { method: 'POST', body: { tasks: drafts } });
          const made = res.filter((x) => !x.existing).length;
          toast(made ? `${made} task(s) created${res.length - made ? `, ${res.length - made} already existed` : ''}` : 'These tasks are already on the board');
          await reopen();
        } catch (e) { toast(e.message, true); rt.disabled = false; }
      };
    }
    $$('[data-task]', dlg).forEach((a) => (a.onclick = (e) => { e.preventDefault(); closeModal(); taskModal(+a.dataset.task); }));
  }
}

// ---------------- Diagnose ----------------
VIEWS.diagnose = async (el) => {
  const m = S.m; const pre = m.phase === 'pre-event'; const e = m.engagement;
  el.innerHTML = `
    <div class="grid g2">
      <div class="card">
        <div class="card-head"><h3>Where the plan breaks</h3><span class="spacer"></span><button class="btn sm" data-ask="Why did we miss the visitor target?">Explain ✦</button></div>
        <div class="table-wrap"><table class="t"><thead><tr><th>Stage</th><th class="num">Actual</th><th class="num">Plan requires</th><th class="num">Attainment</th></tr></thead><tbody>
          ${m.stages.map((s) => `<tr ${m.bottleneck && s.stage === m.bottleneck.stage ? 'class="heat-bad"' : ''}><td>${esc(s.stage)}${m.bottleneck && s.stage === m.bottleneck.stage ? ' ' + pill('bad', 'bottleneck') : ''}</td><td class="num">${s.stage.includes('→') ? pct(s.actual) : n0(s.actual)}</td><td class="num">${s.stage.includes('→') ? pct(s.goal) : n0(s.goal)}</td><td class="num">${s.attainment === null ? '⏳' : pct(s.attainment)}</td></tr>`).join('')}
        </tbody></table></div>
        <p class="note" style="margin-top:10px">Plan-implied rates come from the active target version (${esc(m.target.version)}): registration goal ÷ identified goal and visitor goal ÷ registration goal.</p>
        <h4 style="margin-top:14px">Registration status → attendance</h4>
        <div class="table-wrap"><table class="t"><thead><tr><th>Latest status</th><th class="num">Registrations</th><th class="num">Attended</th></tr></thead><tbody>
          ${Object.entries(e.status_attendance).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${n0(m.totals[k])}</td><td class="num">${pre ? '⏳' : pct(v)}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Engagement signals vs attendance</h3><span class="spacer small muted">registrants only · baseline ${pct(e.base_attendance)}</span></div>
        ${pre ? '<div class="empty">Attendance outcomes are unknown before the event. Move the snapshot to 13 Apr or later.</div>' : '<div class="chart-box"><canvas id="sigChart"></canvas></div>'}
        <p class="note" style="margin-top:10px">Correlational, not causal (no holdout group). High-intent actions (questions, brochure) lift attendance; nurture emails show no measurable lift.</p>
      </div>
    </div>
    <div class="grid g2">
      <div class="card"><div class="card-head"><h3>Lead time to event vs attendance</h3></div>${pre ? '<div class="empty">Available after the event.</div>' : '<div class="chart-box"><canvas id="ltChart"></canvas></div>'}
        <p class="note" style="margin-top:10px">People who registered more than 4 weeks out attend about 7pt less, so early sign-ups need reminders.</p></div>
      <div class="card"><div class="card-head"><h3>Gate operations</h3><span class="spacer"></span><button class="btn sm" data-ask="Show gate operations">Details ✦</button></div>
        ${pre ? '<div class="empty">No check-ins yet at this snapshot.</div>' : `<div class="chart-box"><canvas id="gateChart"></canvas></div>
        <div class="grid g4" style="margin-top:10px">
          <div><h4>Denied, never in</h4><b class="bad">${n0(m.ops.denied_never_admitted)}</b></div><div><h4>Pending, never in</h4><b class="bad">${n0(m.ops.pending_never_admitted)}</b></div>
          <div><h4>Manual-only</h4><b>${n0(m.ops.manual_only_visitors)}</b></div><div><h4>Peak hour</h4><b>${m.ops.peak_hour ? esc(m.ops.peak_hour.hour.slice(5)) + ' · ' + m.ops.peak_hour.admissions : '—'}</b></div></div>`}
      </div>
    </div>
    <div class="card"><div class="card-head"><h3>Weekly registrations & cost per registration</h3></div><div class="chart-box"><canvas id="weekChart"></canvas></div></div>`;
  if (!pre) {
    const order = ['event_question_submitted', 'brochure_download', 'nurture_email_clicked', 'nurture_email_opened', 'nurture_email_sent', 'opted_out'];
    const lbl = { event_question_submitted: 'Asked a question', brochure_download: 'Brochure download', nurture_email_clicked: 'Email clicked', nurture_email_opened: 'Email opened', nurture_email_sent: 'Email received', opted_out: 'Opted out' };
    const ks = order.filter((k) => e.by_signal[k]);
    chart($('#sigChart'), { type: 'bar', data: { labels: ks.map((k) => lbl[k]), datasets: [{ label: 'Attendance rate', data: ks.map((k) => +(e.by_signal[k].attendance * 100).toFixed(1)), backgroundColor: ks.map((k) => (e.by_signal[k].attendance - e.base_attendance > 0.03 ? '#059669' : '#94a3b8')) },
      { type: 'line', label: 'Baseline', data: ks.map(() => +(e.base_attendance * 100).toFixed(1)), borderColor: '#dc2626', borderDash: [5, 4], pointRadius: 0 }] }, options: { scales: { y: { min: 50, ticks: { callback: (v) => v + '%' } } } } });
    chart($('#ltChart'), { type: 'bar', data: { labels: e.lead_time.map((x) => x.label), datasets: [{ label: 'Attendance', data: e.lead_time.map((x) => +(x.attendance * 100).toFixed(1)), backgroundColor: '#4f46e5', yAxisID: 'y' }, { type: 'line', label: 'Registrations', data: e.lead_time.map((x) => x.registrations), borderColor: '#f59e0b', yAxisID: 'y2' }] },
      options: { scales: { y: { min: 50, ticks: { callback: (v) => v + '%' } }, y2: { position: 'right', grid: { drawOnChartArea: false } } } } });
    chart($('#gateChart'), { type: 'bar', data: { labels: m.ops.hourly.map((h) => h.hour.slice(5)), datasets: [{ label: 'Verified admissions per hour', data: m.ops.hourly.map((h) => h.admissions), backgroundColor: m.ops.hourly.map((h) => (m.ops.peak_hour && h.hour === m.ops.peak_hour.hour ? '#dc2626' : '#6366f1')) }] } });
  }
  const s = m.series; const weeks = [];
  for (let i = 0; i < s.length; i += 7) { const w = s.slice(i, i + 7); weeks.push({ l: w[0].date.slice(5), r: w.reduce((a, x) => a + x.registrations, 0), sp: w.reduce((a, x) => a + x.spend, 0) }); }
  chart($('#weekChart'), { type: 'bar', data: { labels: weeks.map((w) => 'wk ' + w.l), datasets: [{ label: 'Registrations', data: weeks.map((w) => w.r), backgroundColor: '#4f46e5', yAxisID: 'y' }, { type: 'line', label: 'Cost per registration (₹)', data: weeks.map((w) => (w.r ? Math.round(w.sp / w.r) : null)), borderColor: '#f59e0b', yAxisID: 'y2', spanGaps: true }] },
    options: { scales: { y: { beginAtZero: true }, y2: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { callback: (v) => '₹' + v } } } } });
  bindCommon(el);
};

// ---------------- Recommendations ----------------
VIEWS.plan = async (el) => {
  const recs = await api(`/api/recommendations?asOf=${S.asOf}`);
  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h3>Growth strategies</h3><span class="muted small">5 ranked strategies with scale / fix / stop verdicts, calculated from the snapshot ${esc(S.asOf)}</span><span class="spacer"></span><button class="btn sm" data-ask="What should we do next?">Discuss with AI ✦</button></div>
      <div class="stack">${recs.map((r) => `<div class="rec">
        <div class="n">${r.rank}</div>
        <div><b>${esc(r.title)}</b>${r.verdict ? ` <span class="pill" style="margin-left:6px">${esc(r.verdict)}</span>` : ''}
          <div class="meta">
            ${r.what_it_does ? `<span><b>What it does:</b> ${esc(r.what_it_does)}</span>` : ''}
            <span><b>Evidence:</b> ${esc(r.evidence)}</span>
            ${r.calculation ? `<span><b>Calculation / assumption:</b> ${esc(r.calculation)}</span>` : ''}
            <span><b>Expected impact:</b> ${esc(r.impact)}</span>
            ${r.budget ? `<span><b>Budget:</b> ${esc(r.budget)}</span>` : ''}
            ${r.timeline ? `<span><b>Timeline:</b> ${esc(r.timeline)}</span>` : ''}
            <span><b>Success KPI:</b> ${esc(r.kpi)}</span>
          </div>
          <details style="margin-top:6px"><summary class="small">${r.tasks.length} draft task(s)</summary><ul class="small">${r.tasks.map((t) => `<li><b>${esc(t.title)}</b> · ${esc(t.priority)} · due ${esc(t.due_date || '—')}${t.kpi ? ' · KPI: ' + esc(t.kpi) : ''}${t.action_items && t.action_items.length ? `<ul>${t.action_items.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}</li>`).join('')}</ul></details>
        </div>
        <div class="stack rec-actions">${recButton(r)}${r.type === 'budget' ? '<a class="btn sm" href="#/simulate">Simulate</a>' : ''}</div>
      </div>`).join('') || '<div class="empty">No recommendations at this snapshot.</div>'}</div>
    </div>`;
  $$('[data-rec]', el).forEach((b) => (b.onclick = async () => {
    const r = recs.find((x) => x.id === b.dataset.rec); if (!r || !r.tasks.length) return;
    b.disabled = true; b.textContent = 'Creating…';
    try {
      const res = await api('/api/tasks/bulk', { method: 'POST', body: { tasks: r.tasks.map((t) => ({ ...t, source: 'recommendation' })) } });
      const made = res.filter((x) => !x.existing).length;
      toast(made ? `${made} task(s) added to the execution board${res.length - made ? ` · ${res.length - made} already existed` : ''}` : 'All of these tasks are already on the board');
      await loadCore(); b.textContent = '✓ On the board';
    } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = `Create ${r.tasks.length} task(s)`; }
  }));
  bindCommon(el);
};

function recButton(r) {
  if (!r.tasks.length) return '';
  const open = r.tasks.filter((t) => hasOpenTask(t.title, t.campaign_id)).length;
  if (open === r.tasks.length) return `<button class="btn sm" disabled title="Every draft task already has an open task on the board">✓ On the board</button>`;
  return `<button class="btn primary sm" data-rec="${esc(r.id)}">Create ${r.tasks.length - open} task(s)</button>${open ? `<span class="small muted">${open} already on board</span>` : ''}`;
}

// ---------------- Simulator ----------------
VIEWS.simulate = async (el) => {
  const m = S.m; const pre = m.phase === 'pre-event';
  const byId = (id) => m.campaigns.find((c) => c.id === id);
  const nameOf = (id) => (byId(id) ? byId(id).name : id);
  const ids = m.campaigns.map((c) => c.id);
  // Saved moves may reference campaigns that were deleted since; repair them.
  const pickOther = (not) => ids.find((x) => x !== not) || not;
  S.sim.moves = (S.sim.moves || []).filter((mv) => mv && byId(mv.from) && byId(mv.to));
  if (!S.sim.moves.length && ids.length > 1) {
    const from = byId('C02') ? 'C02' : ids[0]; const to = byId('C04') && from !== 'C04' ? 'C04' : pickOther(from);
    S.sim.moves = [{ from, to, amount: 30000 }];
  }
  if (!(S.sim.diminishing >= 1 && S.sim.diminishing <= 2)) S.sim.diminishing = 1.3;
  const opts = (sel) => m.campaigns.map((c) => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)} (${inr(pre ? c.cpr : c.cpv)})</option>`).join('');
  if (ids.length < 2) { el.innerHTML = '<div class="card"><div class="empty">At least two campaigns are needed to simulate a reallocation.</div></div>'; return; }
  el.innerHTML = `
    <div class="grid g-2-1">
      <div class="card">
        <div class="card-head"><h3>Budget reallocation scenario</h3><span class="muted small">same total budget; money moves from one campaign to another</span></div>
        <div class="stack" id="moves">${S.sim.moves.map((mv, i) => `<div class="sim-row" data-i="${i}">
          <label class="field">From<select name="from">${opts(mv.from)}</select></label><label class="field">To<select name="to">${opts(mv.to)}</select></label>
          <label class="field">Amount ₹<input type="number" name="amount" value="${esc(mv.amount)}" min="500" max="10000000" step="500" inputmode="numeric"></label><button class="btn ghost" data-rm="${i}" title="Remove move" aria-label="Remove move">✕</button></div>`).join('')}</div>
        <div class="row sim-controls" style="margin-top:10px"><button class="btn" id="addMove" ${S.sim.moves.length >= 10 ? 'disabled' : ''}>+ Add move</button><button class="btn" id="presetMove">Load recommended move</button>
          <label class="field dim-field">Diminishing returns on receivers: <b id="dimV">${S.sim.diminishing.toFixed(2)}×</b><input type="range" id="dim" min="1" max="2" step="0.05" value="${S.sim.diminishing}"></label></div>
        <div id="simOut" style="margin-top:14px" aria-live="polite"></div>
      </div>
      <div class="card"><h3>How the model works</h3>
        <ul class="small">
          <li>Removing ₹X from a campaign loses <b>X ÷ its average ${pre ? 'cost per expected visitor (CPR ÷ plan show rate)' : 'CPV'}</b> visitors.</li>
          <li>Adding ₹X to a campaign gains <b>X ÷ (its CPV × diminishing factor)</b>. 1.3× means the next rupee is assumed to be 30% less efficient than the average one.</li>
          <li>You cannot move more than a campaign has spent; when several moves draw on the same campaign the total is capped and flagged.</li>
          <li>Small, people-driven channels (referrals, communities) need capacity (more referrers, partners) to absorb money; the model flags it.</li>
          <li>Treat results as a planning estimate. Validate with a 2-week test on half the amount before moving the rest.</li>
        </ul>
      </div>
    </div>`;
  const out = $('#simOut', el);
  const read = () => {
    S.sim.moves = $$('.sim-row', el).map((r) => ({ from: $('[name=from]', r).value, to: $('[name=to]', r).value, amount: Number($('[name=amount]', r).value) }));
    S.sim.diminishing = +$('#dim', el).value;
  };
  const validate = () => {
    for (const [i, mv] of S.sim.moves.entries()) {
      if (mv.from === mv.to) return `Move ${i + 1}: choose two different campaigns.`;
      if (!Number.isFinite(mv.amount) || mv.amount <= 0) return `Move ${i + 1}: amount must be greater than ₹0.`;
      if (mv.amount > 1e7) return `Move ${i + 1}: amount is unrealistically large.`;
    }
    return null;
  };
  let reqSeq = 0; let last = null;
  const run = async () => {
    read(); $('#dimV', el).textContent = S.sim.diminishing.toFixed(2) + '×';
    $$('.sim-row', el).forEach((r) => r.classList.toggle('invalid', $('[name=from]', r).value === $('[name=to]', r).value));
    const err = validate();
    const seq = ++reqSeq;
    if (err) { last = null; out.innerHTML = `<div class="note bad">${esc(err)}</div>`; return; }
    out.classList.add('loading');
    try {
      const r = await api('/api/whatif', { method: 'POST', body: { moves: S.sim.moves, diminishing: S.sim.diminishing, asOf: S.asOf } });
      if (seq !== reqSeq || !out.isConnected) return; // a newer edit already started another run
      last = { r, moves: S.sim.moves.map((x) => ({ ...x })) };
      out.innerHTML = `<div class="grid g3"><div><h4>Baseline visitors</h4><div class="big-result">${n0(r.baseline_visitors)}</div></div><div><h4>Scenario visitors</h4><div class="big-result ${r.net_visitors >= 0 ? 'good' : 'bad'}">${n0(r.new_visitors)}</div></div><div><h4>Net change</h4><div class="big-result ${r.net_visitors >= 0 ? 'good' : 'bad'}">${r.net_visitors > 0 ? '+' : ''}${n0(r.net_visitors)}</div><div class="small muted">vs goal ${n0(m.target.visitor_goal)}</div></div></div>
        <div class="table-wrap" style="margin-top:10px"><table class="t"><thead><tr><th>From → To</th><th class="num">Amount</th><th class="num">Lost</th><th class="num">Gained</th><th class="num">Net</th><th class="num">Receiver marginal CPV</th></tr></thead><tbody>
        ${r.lines.map((l) => `<tr><td>${esc(l.from)} → ${esc(l.to)}${l.caveat ? `<div class="small warn">${esc(l.caveat)}</div>` : ''}</td><td class="num">${inr(l.amount)}${l.requested && l.requested !== l.amount ? `<div class="small muted">asked ${inr(l.requested)}</div>` : ''}</td><td class="num bad">−${n0(l.visitors_lost)}</td><td class="num good">+${n0(l.visitors_gained)}</td><td class="num"><b>${l.net > 0 ? '+' : ''}${n0(l.net)}</b></td><td class="num">${inr(l.to_marginal_cpv)}</td></tr>`).join('')}</tbody></table></div>
        <div class="row" style="margin-top:10px">${r.net_visitors > 0 ? '<button class="btn primary" id="simTask">Create a task for this move</button>' : '<span class="small muted">This scenario does not add visitors, so no task is suggested.</span>'}</div>`;
      const st = $('#simTask', out);
      if (st) st.onclick = async () => {
        if (!last) return;
        const moved = last.r.lines.reduce((a, l) => a + (l.amount || 0), 0);
        const title = `Reallocate ${inr(moved)}: ${last.moves.map((x) => `${nameOf(x.from)} → ${nameOf(x.to)}`).join(', ')}`.slice(0, 200);
        st.disabled = true;
        try {
          const res = await api('/api/tasks/bulk', { method: 'POST', body: { tasks: [{ title, campaign_id: last.moves[0].from, priority: 'high', due_date: addDaysIso(todayIst(), 3), kpi: `Net +${Math.round(last.r.net_visitors)} visitors at the same budget`, source: 'simulator', action_items: ['Run a 2-week test with 50% of the amount', 'Track receiving campaign CPV weekly', 'Roll back if receiving CPV rises >30%'] }] } });
          toast(res[0].existing ? `Task #${res[0].id} for this move already exists` : `Task #${res[0].id} created on the execution board`);
          st.textContent = '✓ On the board'; await loadCore();
        } catch (e) { toast(e.message, true); st.disabled = false; }
      };
    } catch (e) { if (seq === reqSeq) out.innerHTML = `<div class="note bad">${esc(e.message)}</div>`; }
    finally { if (seq === reqSeq) out.classList.remove('loading'); }
  };
  const debounced = debounce(run, 300);
  // Listeners are bound to elements that are replaced on every re-render, so they never stack.
  $('#moves', el).addEventListener('change', run);
  $('#moves', el).addEventListener('input', (e) => { if (e.target.name === 'amount') debounced(); });
  $('#dim', el).addEventListener('input', debounced);
  $('#addMove', el).onclick = () => {
    read(); if (S.sim.moves.length >= 10) return;
    const cut = m.campaigns.find((c) => c.decision === 'CUT'); const from = cut ? cut.id : ids[0];
    const scale = m.campaigns.find((c) => c.decision === 'SCALE' && c.id !== from);
    S.sim.moves.push({ from, to: scale ? scale.id : pickOther(from), amount: 10000 }); VIEWS.simulate(el);
  };
  $('#presetMove', el).onclick = () => {
    const cut = m.campaigns.filter((c) => c.decision === 'CUT' && c.spend > 0); const scale = m.campaigns.filter((c) => c.decision === 'SCALE').sort((a, b) => (a.cpv || a.cpr) - (b.cpv || b.cpr)).slice(0, 3);
    if (!cut.length || !scale.length) return toast('No CUT → SCALE pair at this snapshot', true);
    S.sim.moves = cut.flatMap((c) => scale.map((s) => ({ from: c.id, to: s.id, amount: Math.max(500, Math.round(c.spend * 0.5 / scale.length / 500) * 500) }))).slice(0, 10); VIEWS.simulate(el);
  };
  $$('[data-rm]', el).forEach((b) => (b.onclick = () => { read(); S.sim.moves.splice(+b.dataset.rm, 1); VIEWS.simulate(el); }));
  run();
};
function addDaysIso(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

// ---------------- Tasks ----------------
VIEWS.tasks = async (el) => {
  const f = S.taskFilter; const m = S.m;
  let tasks = S.tasks;
  if (f.owner) tasks = tasks.filter((t) => t.owner_id === f.owner);
  if (f.campaign) tasks = tasks.filter((t) => (f.campaign === 'none' ? !t.campaign_id : t.campaign_id === f.campaign));
  if (f.q) tasks = tasks.filter((t) => (t.title + ' ' + (t.description || '')).toLowerCase().includes(f.q.toLowerCase()));
  const sum = { open: S.tasks.filter((t) => t.status !== 'done').length, overdue: S.tasks.filter((t) => t.overdue).length, done: S.tasks.filter((t) => t.status === 'done').length };
  el.innerHTML = `
    <div class="card"><div class="row">
      <button class="btn primary" id="newTask">+ New task</button>
      <select id="fOwner"><option value="">All owners</option>${S.owners.map((o) => `<option value="${o.id}" ${o.id === f.owner ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
      <select id="fCamp"><option value="">All campaigns</option><option value="none" ${f.campaign === 'none' ? 'selected' : ''}>No campaign</option>${m.campaigns.map((c) => `<option value="${c.id}" ${c.id === f.campaign ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <input type="text" id="fQ" placeholder="Search tasks…" value="${esc(f.q)}">
      <span style="margin-left:auto" class="row small"><span>${sum.open} open</span>${sum.overdue ? pill('overdue', `${sum.overdue} overdue`) : ''}<span class="muted">${sum.done} done</span><button class="btn sm" data-ask="Show overdue tasks">Ask AI ✦</button></span>
    </div></div>
    ${S.tasks.length ? '' : `<div class="empty">No tasks yet. Create one, use <a href="#/plan">Recommendations</a> or ask the AI analyst to “turn the recommendations into tasks”.</div>`}
    <div class="board">${['todo', 'in_progress', 'blocked', 'done'].map((st) => {
      const list = tasks.filter((t) => t.status === st);
      return `<div class="col" data-status="${st}"><div class="col-head"><span>${STATUS_LABEL[st]}</span><span class="pill grey">${list.length}</span></div>
        ${list.map((t) => `<div class="task ${t.overdue ? 'overdue' : ''}" draggable="true" data-task="${t.id}">
          <div class="tt">${esc(t.title)}</div>
          <div class="tm">${pill(t.priority)}${t.campaign_name ? `<span>▤ ${esc(t.campaign_name)}</span>` : ''}<span>👤 ${esc(t.owner_name || 'Unassigned')}</span><span class="${t.overdue ? 'bad' : ''}">📅 ${t.due_date || 'no date'}${t.overdue ? ' (overdue)' : ''}</span>${t.source && t.source !== 'manual' ? pill('assistant', t.source) : ''}</div>
          ${t.kpi ? `<div class="small muted" style="margin-top:4px">KPI: ${esc(t.kpi)}</div>` : ''}
          ${t.items_total ? `<div class="progress"><i style="width:${(t.items_done / t.items_total) * 100}%"></i></div><div class="small muted">${t.items_done}/${t.items_total} action items</div>` : ''}
          <label class="move-status small muted">Move to <select data-move="${t.id}" aria-label="Change status of task #${t.id}">${Object.entries(STATUS_LABEL).map(([k, v]) => `<option value="${k}" ${k === t.status ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        </div>`).join('') || '<div class="col-empty small muted">Nothing here</div>'}</div>`;
    }).join('')}</div>`;
  $('#newTask').onclick = () => taskModal(null, {});
  $('#fOwner').onchange = (e) => { f.owner = e.target.value; VIEWS.tasks(el); };
  $('#fCamp').onchange = (e) => { f.campaign = e.target.value; VIEWS.tasks(el); };
  $('#fQ').oninput = debounce((e) => { f.q = e.target.value.slice(0, 100); if (!el.isConnected) return; VIEWS.tasks(el).then(() => { const q = $('#fQ', el); if (q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } }); }, 250);
  let moving = false;
  const move = async (id, status) => {
    const t = S.tasks.find((x) => x.id === id);
    if (!t || !STATUS_LABEL[status] || t.status === status || moving) return;
    moving = true;
    try { await api(`/api/tasks/${id}`, { method: 'PATCH', body: { status } }); toast(`Task #${id} → ${STATUS_LABEL[status]}`); await loadCore(); }
    catch (err) { toast(err.message, true); }
    finally { moving = false; if (el.isConnected) VIEWS.tasks(el); }
  };
  let dragging = false;
  $$('.task', el).forEach((card) => {
    card.tabIndex = 0; card.setAttribute('role', 'button');
    card.onclick = (e) => { if (dragging || e.target.closest('.move-status')) return; taskModal(+card.dataset.task); };
    card.onkeydown = (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); taskModal(+card.dataset.task); } };
    card.ondragstart = (e) => { dragging = true; card.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.dataset.task); };
    card.ondragend = () => { card.classList.remove('dragging'); setTimeout(() => { dragging = false; }, 0); };
  });
  $$('[data-move]', el).forEach((s) => {
    s.onclick = (e) => e.stopPropagation();
    s.onchange = () => move(+s.dataset.move, s.value);
  });
  $$('.col', el).forEach((col) => {
    col.ondragover = (e) => { e.preventDefault(); col.classList.add('drop'); };
    col.ondragleave = (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop'); };
    col.ondrop = (e) => {
      e.preventDefault(); col.classList.remove('drop');
      const id = parseInt(e.dataTransfer.getData('text/plain'), 10);
      if (Number.isInteger(id)) move(id, col.dataset.status);
    };
  });
  bindCommon(el);
};
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

async function taskModal(id, defaults = {}) {
  let t;
  try { t = id ? await api(`/api/tasks/${id}`) : { title: '', status: 'todo', priority: 'medium', due_date: addDaysIso(todayIst(), 7), ...defaults }; }
  catch (e) { toast(e.message, true); if (id) { await loadCore().catch(() => {}); if (S.view === 'tasks') render(); } return; }
  const m = S.m;
  const itemRow = (a, key) => `<div class="item ${a.done ? 'done' : ''}" ${a.id ? `data-item="${a.id}"` : `data-pending="${key}"`}><input type="checkbox" ${a.done ? 'checked' : ''} ${a.id ? '' : 'disabled'} aria-label="Mark done"><span>${esc(a.text)}</span><button class="btn ghost sm" type="button" data-del-item aria-label="Remove item">✕</button></div>`;
  const campaignKnown = !t.campaign_id || m.campaigns.some((c) => c.id === t.campaign_id);
  const body = `
    <div class="form-grid">
      <label class="field full">Title<input type="text" name="title" value="${esc(t.title)}" maxlength="200" required placeholder="e.g. Sign 5 new partner colleges"></label>
      <label class="field">Campaign<select name="campaign_id"><option value="">— none —</option>${campaignKnown ? '' : `<option value="${esc(t.campaign_id)}" selected>${esc(t.campaign_name || t.campaign_id)} (removed)</option>`}${m.campaigns.map((c) => `<option value="${esc(c.id)}" ${c.id === t.campaign_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label class="field">Owner<select name="owner_id"><option value="">Unassigned (defaults to campaign owner)</option>${S.owners.map((o) => `<option value="${esc(o.id)}" ${o.id === t.owner_id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select></label>
      <label class="field">Due date<input type="date" name="due_date" value="${esc(t.due_date || '')}" min="2025-01-01" max="2099-12-31"></label>
      <label class="field">Priority<select name="priority">${['low', 'medium', 'high', 'critical'].map((p) => `<option ${p === t.priority ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
      <label class="field">Status<select name="status">${Object.entries(STATUS_LABEL).map(([k, v]) => `<option value="${k}" ${k === t.status ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="field">Success KPI<input type="text" name="kpi" value="${esc(t.kpi || '')}" maxlength="300" placeholder="e.g. CPV ≤ ₹100"></label>
      <label class="field full">Description<textarea name="description" maxlength="4000">${esc(t.description || '')}</textarea></label>
    </div>
    <div><b>Action items</b>
      <div class="items" id="items" style="margin-top:6px">${(t.action_items || []).map((a) => itemRow(typeof a === 'string' ? { text: a } : a, '')).join('')}</div>
      <div class="row" style="margin-top:6px"><input type="text" id="newItem" maxlength="300" placeholder="Add an action item…" style="flex:1;min-width:0"><button class="btn sm" id="addItem" type="button">Add</button></div>
    </div>
    ${id ? `<div class="small muted">Created ${esc(t.created_at)} · updated ${esc(t.updated_at)} · source ${esc(t.source)}</div>` : ''}`;
  // Unsaved items for a new task, keyed so deleting one never removes a different entry.
  const pending = new Map(); let pendingKey = 0;
  let touched = false;
  const dlg = modal(id ? `Task #${id}` : 'New task', body, [
    id ? { label: 'Delete', cls: 'danger', on: async () => { if (!confirm(`Delete task #${id} and its action items?`)) return false; await api(`/api/tasks/${id}`, { method: 'DELETE' }); toast('Task deleted'); touched = false; refresh(); } } : null,
    { label: id ? 'Close' : 'Cancel' },
    { label: id ? 'Save' : 'Create task', cls: 'primary', on: async (root) => {
      const b = formData(root, ['title', 'campaign_id', 'owner_id', 'due_date', 'priority', 'status', 'kpi', 'description']);
      b.title = b.title.trim();
      if (!b.title) { toast('Task title is required', true); $('[name=title]', root).focus(); return false; }
      if (b.due_date && !isIsoDate(b.due_date)) { toast('Due date is not a valid date', true); return false; }
      if (!id && b.due_date && b.due_date < todayIst() && !confirm('The due date is in the past, so the task will show as overdue. Create it anyway?')) return false;
      if (id) await api(`/api/tasks/${id}`, { method: 'PATCH', body: b });
      else await api('/api/tasks', { method: 'POST', body: { ...b, action_items: [...pending.values()] } });
      toast(id ? 'Task saved' : 'Task created'); touched = false; refresh();
    } },
  ]);
  // Item edits save immediately; refresh the board however the dialog is closed.
  dlg._onClose = () => { if (touched) refresh(); };
  const itemsEl = $('#items', dlg);
  itemsEl.addEventListener('change', async (e) => {
    const row = e.target.closest('.item'); if (!row || !row.dataset.item || e.target.type !== 'checkbox') return;
    const cb = e.target; const want = cb.checked;
    row.classList.toggle('done', want); cb.disabled = true;
    try { await api(`/api/items/${row.dataset.item}`, { method: 'PATCH', body: { done: want } }); touched = true; }
    catch (err) { cb.checked = !want; row.classList.toggle('done', !want); toast(err.message, true); }
    finally { cb.disabled = false; }
  });
  itemsEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-del-item]'); if (!btn) return;
    const row = btn.closest('.item');
    if (row.dataset.pending !== undefined) { pending.delete(row.dataset.pending); row.remove(); return; }
    btn.disabled = true;
    try { await api(`/api/items/${row.dataset.item}`, { method: 'DELETE' }); row.remove(); touched = true; }
    catch (err) { toast(err.message, true); btn.disabled = false; }
  });
  const input = $('#newItem', dlg); const addBtn = $('#addItem', dlg);
  const exists = (v) => $$('.item span', itemsEl).some((s) => normTitle(s.textContent) === normTitle(v));
  const add = async () => {
    const v = input.value.trim(); if (!v) return;
    if (exists(v)) { toast('That action item is already in the list', true); return; }
    if ($$('.item', itemsEl).length >= 50) { toast('A task can have at most 50 action items', true); return; }
    if (id) {
      addBtn.disabled = true;
      try {
        const r = await api(`/api/tasks/${id}/items`, { method: 'POST', body: { text: v } });
        const it = r.action_items.find((a) => a.id === r.new_item_id) || r.action_items[r.action_items.length - 1];
        itemsEl.insertAdjacentHTML('beforeend', itemRow(it, '')); input.value = ''; touched = true;
      } catch (err) { toast(err.message, true); }
      finally { addBtn.disabled = false; input.focus(); }
    } else {
      const key = String(++pendingKey); pending.set(key, v);
      itemsEl.insertAdjacentHTML('beforeend', itemRow({ text: v }, key)); input.value = ''; input.focus();
    }
  };
  addBtn.onclick = add; input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
}

// ---------------- Activity & data ----------------
VIEWS.activity = async (el) => {
  const [acts, health] = await Promise.all([api('/api/activity?limit=200'), api('/api/health')]);
  const m = S.m;
  el.innerHTML = `
    <div class="grid g2">
      <div class="card"><div class="card-head"><h3>Data & definitions</h3></div>
        <div class="table-wrap"><table class="t"><tbody>
          <tr><td>Source</td><td>Attendee Dataset.xlsx · imported ${esc(health.imported_at || '—')}</td></tr>
          <tr><td>History window</td><td>${esc(m.event.history_start)} → ${esc(m.event.history_end)} · event ${esc(m.event.starts.replace('T', ' '))} → ${esc(m.event.ends.replace('T', ' '))} IST</td></tr>
          <tr><td>Active target</td><td>${esc(m.target.version)} (effective ${esc(m.target.effective_at.replace('T', ' '))})</td></tr>
          <tr><td>Excluded from targets</td><td>${n0(m.totals.excluded_people)} internal/staff/test people, ${n0(m.totals.excluded_admissions)} of their admissions</td></tr>
          <tr><td>Ledger credits</td><td>${m.totals.credits.map((c) => `${esc(c.campaign)} ${inr(c.amount)} (${c.date})`).join('; ') || 'none'}</td></tr>
          <tr><td>AI assistant</td><td>Deterministic analyst${health.llm ? ` + Gemini (${esc(health.llm)}) for open-ended questions` : ' (Gemini off: set GEMINI_API_KEY in .env to enable)'}</td></tr>
        </tbody></table></div>
        <ul class="small">
          <li><b>Verified visitor</b> = distinct external person with ≥1 check-in that is <code>admitted</code> and <code>verified</code>.</li>
          <li><b>Registration status</b> = latest history version at or before the snapshot (no future leakage).</li>
          <li><b>Spend</b> = net INR (debits − credits) including manual entries. <b>Attribution</b> = first-touch campaign.</li>
          <li><b>Anonymous counts</b> (impressions, reach, sessions, starts) are never treated as people. Duplicate source IDs are dropped on import.</li>
        </ul>
        <div class="row"><button class="btn" id="reimport">Re-import source data (keep tasks & edits)</button><button class="btn danger" id="resetAll">Factory reset</button></div>
      </div>
      <div class="card"><div class="card-head"><h3>Activity log</h3><span class="muted small">every change by users and the AI assistant</span></div>
        <div class="table-wrap" style="max-height:520px"><table class="t"><thead><tr><th>When (IST)</th><th>Actor</th><th>Action</th><th>Detail</th></tr></thead><tbody>
          ${acts.map((a) => `<tr><td class="nowrap small">${esc(a.at)}</td><td>${pill(a.actor === 'assistant' ? 'assistant' : 'grey', a.actor)}</td><td class="nowrap">${esc(a.action)}</td><td class="small muted">${esc(shortDetail(a.detail))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No activity yet.</td></tr>'}
        </tbody></table></div>
      </div>
    </div>`;
  const busyBtn = (btn, fn) => async () => { btn.disabled = true; const label = btn.textContent; btn.textContent = 'Working…'; try { await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = label; } };
  $('#reimport', el).onclick = busyBtn($('#reimport', el), async () => { await api('/api/admin/reimport', { method: 'POST', body: {} }); toast('Re-imported source data'); await refresh(); });
  $('#resetAll', el).onclick = busyBtn($('#resetAll', el), async () => {
    if (!confirm('Delete ALL tasks, manual entries, new campaigns and chat history, then re-import?')) return;
    if (prompt('This cannot be undone. Type RESET to confirm.') !== 'RESET') return toast('Reset cancelled');
    await api('/api/admin/reimport', { method: 'POST', body: { reset: true, confirm: 'RESET' } }); toast('Reset complete'); chatLoad(); await refresh();
  });
};
function shortDetail(d) { try { const o = JSON.parse(d); return Object.entries(o).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ').slice(0, 220); } catch { return String(d || '').slice(0, 220); } }

// ---------------- modal / forms ----------------
function modal(title, body, buttons) {
  closeModal();
  const back = document.createElement('div'); back.className = 'modal-back'; back.id = 'modalBack';
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle"><header><h3 id="modalTitle">${esc(title)}</h3><span style="margin-left:auto"></span><button class="btn ghost sm" data-close aria-label="Close">✕</button></header><div class="body">${body}</div><footer></footer></div>`;
  document.body.classList.add('modal-open');
  const foot = $('footer', back);
  buttons.filter(Boolean).forEach((b) => {
    const btn = document.createElement('button'); btn.className = 'btn ' + (b.cls || ''); btn.textContent = b.label; btn.type = 'button';
    btn.onclick = async () => {
      if (!b.on) return closeModal();
      btn.disabled = true;
      try { const r = await b.on(back); if (r !== false) closeModal(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
    };
    foot.appendChild(btn);
  });
  back.addEventListener('mousedown', (e) => { if (e.target === back) closeModal(); });
  $('[data-close]', back).onclick = closeModal;
  document.body.appendChild(back);
  // Don't pop the on-screen keyboard over the dialog on touch devices.
  const first = $('input[type=text], textarea', back); if (first && !matchMedia('(pointer: coarse)').matches) first.focus();
  return back;
}
function closeModal() {
  const m = $('#modalBack'); if (!m) return;
  m.remove(); document.body.classList.remove('modal-open');
  if (typeof m._onClose === 'function') m._onClose();
}
function formData(root, names) { const o = {}; names.forEach((n) => { const el = $(`[name=${n}]`, root); if (el) o[n] = el.value; }); return o; }
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('#modalBack')) closeModal();
  else if ($('#app').classList.contains('nav-open')) closeNav();
  else if (window.innerWidth < 900 && $('#app').classList.contains('chat-open')) setChat(false);
});

function bindCommon(el) {
  $$('[data-camp]', el).forEach((r) => (r.onclick = () => campaignModal(r.dataset.camp)));
  $$('[data-ask]', el).forEach((b) => (b.onclick = () => ask(b.dataset.ask)));
}

// ---------------- chat ----------------
const CID = localStorage.getItem('cid') || (() => { const v = 'c' + Math.random().toString(36).slice(2, 10); localStorage.setItem('cid', v); return v; })();
const STARTERS = ['How are we doing vs target?', 'Why did we miss the visitor target?', 'Which campaign has the best cost per visitor?', 'Compare referrals vs paid social', 'What should we do next?', 'What if we move ₹30k from Paid Social to College Partnerships?', 'Which colleges sent the most students?'];

function addMsg(role, text, meta = {}) {
  const box = $('#msgs');
  $$('.chips.live', box).forEach((c) => c.remove());
  const div = document.createElement('div');
  if (role === 'user') { div.className = 'msg user'; div.textContent = text; }
  else {
    div.className = 'msg bot';
    const chips = [];
    if (meta.pending) chips.push('<button class="chip yes" data-say="yes">✓ Yes, do it</button><button class="chip no" data-say="no">✕ No</button>');
    (meta.suggestions || []).filter((s) => !(meta.pending && /^(yes|no)\b/i.test(s))).slice(0, 3).forEach((s) => chips.push(`<button class="chip" data-say="${esc(s)}">${esc(s)}</button>`));
    div.innerHTML = md(text) + (meta.intent ? `<div class="tag"><span>${esc(meta.mode === 'gemini' ? 'Gemini · grounded on data context' : 'Analytics engine')}</span><span>· snapshot ${esc(meta.as_of || '')}</span><span>· ${esc(meta.intent)}</span></div>` : '') + (chips.length && meta.live ? `<div class="chips live">${chips.join('')}</div>` : '');
  }
  box.appendChild(div);
  $$('[data-say]', div).forEach((b) => (b.onclick = () => ask(b.dataset.say)));
  box.scrollTop = box.scrollHeight;
}
async function chatLoad() {
  const box = $('#msgs'); box.innerHTML = '';
  const hist = await api(`/api/chat/history?conversation_id=${CID}`).catch(() => []);
  if (!hist.length) {
    addMsg('bot', `Hi, I'm your **growth analyst**. I answer from the live database, so every number matches the dashboard and updates when you edit campaigns, spend or tasks.\n\nAsk me what's working, why we missed target, what to do next, or tell me to **turn recommendations into tasks**. If the data can't answer something, I'll tell you.`, { suggestions: STARTERS, live: true });
    $('#msgs .msg.bot:last-child').insertAdjacentHTML('beforeend', `<div class="chips live">${STARTERS.map((s) => `<button class="chip" data-say="${esc(s)}">${esc(s)}</button>`).join('')}</div>`);
    $$('#msgs [data-say]').forEach((b) => (b.onclick = () => ask(b.dataset.say)));
    return;
  }
  hist.forEach((h, i) => addMsg(h.role, h.content, { ...h, live: i === hist.length - 1 }));
}
let busy = false;
async function ask(text) {
  text = String(text || '').trim().slice(0, 2000);
  if (!text) return;
  if (busy) { toast('Please wait for the current answer'); return; }
  closeModal(); setChat(true);
  addMsg('user', text);
  busy = true; $('#composer button[type=submit]').disabled = true;
  const typing = document.createElement('div'); typing.className = 'typing'; typing.textContent = 'Analysing…'; $('#msgs').appendChild(typing); $('#msgs').scrollTop = $('#msgs').scrollHeight;
  try {
    const r = await api('/api/chat', { method: 'POST', body: { conversation_id: CID, message: text, asOf: S.asOf } });
    typing.remove();
    addMsg('bot', r.reply, { ...r, live: true });
    if (r.changed) await render();
  } catch (e) { typing.remove(); addMsg('bot', `⚠️ ${e.message}`); }
  finally { busy = false; $('#composer button[type=submit]').disabled = false; }
}
const resizeCharts = () => setTimeout(() => S.charts.forEach((c) => c.resize()), 220);
function setChat(open) {
  $('#app').classList.toggle('chat-open', open);
  document.body.classList.toggle('chat-overlay', open && window.innerWidth < 900);
  $('#toggleChat').setAttribute('aria-expanded', String(open));
  resizeCharts();
}
function closeNav() { $('#app').classList.remove('nav-open'); $('#menuBtn').setAttribute('aria-expanded', 'false'); }
$('#menuBtn').onclick = () => { const open = !$('#app').classList.contains('nav-open'); $('#app').classList.toggle('nav-open', open); $('#menuBtn').setAttribute('aria-expanded', String(open)); };
$('#navBackdrop').onclick = closeNav;
$('#composer').onsubmit = (e) => { e.preventDefault(); const v = $('#chatInput').value.trim(); if (!v || busy) return; $('#chatInput').value = ''; ask(v); };
$('#chatInput').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } };
$('#chatClear').onclick = async () => { if (busy) return; if (!confirm('Clear this conversation?')) return; try { await api(`/api/chat/history?conversation_id=${CID}`, { method: 'DELETE' }); chatLoad(); } catch (e) { toast(e.message, true); } };
$('#chatClose').onclick = () => setChat(false);
$('#toggleChat').onclick = () => setChat(!$('#app').classList.contains('chat-open'));
$('#chatFab').onclick = () => { setChat(true); if (!matchMedia('(pointer: coarse)').matches) $('#chatInput').focus(); };
let lastW = window.innerWidth;
window.addEventListener('resize', debounce(() => {
  const w = window.innerWidth;
  if (w >= 900) { closeNav(); document.body.classList.remove('chat-overlay'); }
  else if ($('#app').classList.contains('chat-open') && lastW >= 900) setChat(false);
  lastW = w;
}, 150));

// ---------------- boot ----------------
const setAsOf = (d) => {
  const v = clampDate(d);
  if (v !== d) toast(`Snapshot must be between ${HIST.start} and ${HIST.end}`, true);
  S.asOf = v; $('#asOf').value = v; localStorage.setItem('asOf', v); render();
};
$('#asOf').value = S.asOf; $('#asOf').min = HIST.start; $('#asOf').max = HIST.end;
$('#asOf').onchange = (e) => { if (!e.target.value) { e.target.value = S.asOf; return; } setAsOf(e.target.value); };
$$('#presets button').forEach((b) => (b.onclick = () => setAsOf(b.dataset.d)));
window.addEventListener('hashchange', render);
api('/api/health').then((h) => {
  $('#footInfo').innerHTML = `Data imported ${esc((h.imported_at || '').replace('T', ' '))}<br>AI: ${h.llm ? 'engine + Gemini' : 'analytics engine'}`;
  $('#chatMode').textContent = h.llm ? `Grounded analyst + Gemini (${h.llm})` : 'Grounded in live data';
}).catch(() => {});
if (window.innerWidth < 1200) setChat(false);
render();
chatLoad();
