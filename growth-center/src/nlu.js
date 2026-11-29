'use strict';
// Lightweight, deterministic language understanding for the growth analyst:
// entity extraction (campaigns, owners, metrics, dates, amounts) and intent scoring.

const CAMPAIGN_ALIASES = {
  C01: ['campus ambassador', 'ambassador', 'ambassadors', 'peer rep', 'c01'],
  C02: ['paid social', 'social ads', 'paid ads', 'meta ads', 'instagram ads', 'facebook ads', 'paid media', 'paid', 'ads', 'c02'],
  C03: ['creator partner', 'creator', 'creators', 'influencer', 'influencers', 'c03'],
  C04: ['college partnership', 'college partner', 'partnership', 'partnerships', 'college', 'colleges', 'c04'],
  C05: ['student referral', 'referral', 'referrals', 'refer', 'c05'],
  C06: ['organic search', 'organic', 'seo', 'search', 'google', 'c06'],
  C07: ['community group', 'community', 'communities', 'groups', 'whatsapp', 'c07'],
};

const METRICS = [
  { key: 'cpv', label: 'cost per verified visitor', lowerBetter: true, money: true, re: /\b(cpv|cac|cost per (verified )?(visitor|attendee|footfall)|cost per (actual )?attend\w*|acquisition cost|cost to acquire)\b/ },
  { key: 'cpr', label: 'cost per registration', lowerBetter: true, money: true, re: /\b(cpr|cost per (registration|signup|sign-up|reg)|cpa)\b/ },
  { key: 'cpi', label: 'cost per identified person', lowerBetter: true, money: true, re: /\b(cpl|cpi|cost per (lead|identified|person))\b/ },
  { key: 'show_rate', label: 'show rate (verified visitors ÷ registrations)', rate: true, re: /\b(show[- ]?(up)?[- ]?rate|show[- ]up|turn ?out|attendance rate|no[- ]?shows?|showed up|drop[- ]?off after registration)\b/ },
  { key: 'reg_rate', label: 'registration rate (registrations ÷ identified)', rate: true, re: /\b(registration rate|reg rate|conversion( rate)?|convert\w*|lead to registration)\b/ },
  { key: 'opt_out_rate', label: 'opt-out rate', rate: true, lowerBetter: true, re: /\b(opt[- ]?outs?( rate)?|unsubscrib\w*)\b/ },
  { key: 'cancel_rate', label: 'cancellation rate', rate: true, lowerBetter: true, re: /\b(cancel\w*( rate)?)\b/ },
  { key: 'confirm_rate', label: 'confirmation rate', rate: true, re: /\b(confirm(ation)? rate|confirmed rate)\b/ },
  { key: 'ctr', label: 'click-through rate', rate: true, re: /\b(ctr|click[- ]?through( rate)?)\b/ },
  { key: 'spend', label: 'spend', money: true, neutral: true, re: /\b(spend|spent|spending|cost|costs|money|budget used|expense)\b/ },
  { key: 'visitors', label: 'verified visitors', re: /\b(visitors?|attendees?|attendance|footfall|turned up|came)\b/ },
  { key: 'registrations', label: 'registrations', re: /\b(registrations?|regs?|sign ?ups?|registered)\b/ },
  { key: 'confirmed', label: 'confirmed registrations', re: /\bconfirmed\b/ },
  { key: 'waitlisted', label: 'waitlisted registrations', lowerBetter: true, re: /\bwait ?list\w*\b/ },
  { key: 'identified', label: 'identified people', re: /\b(identified|leads?|interested people|prospects)\b/ },
  { key: 'impressions', label: 'impressions', re: /\bimpressions?\b/ },
  { key: 'clicks', label: 'clicks', re: /\bclicks?\b/ },
  { key: 'sessions', label: 'landing-page sessions', re: /\b(sessions?|landing page|traffic)\b/ },
  { key: 'reach', label: 'reported reach (not unique)', re: /\breach\b/ },
];

const MONTHS = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };
const MON_RE = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function norm(text) { return ' ' + String(text || '').toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9₹%.'\-/ ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' '; }

function findCampaigns(t, campaigns) {
  const hits = [];
  for (const c of campaigns) {
    const aliases = [...(CAMPAIGN_ALIASES[c.id] || []), c.name.toLowerCase(), c.id.toLowerCase(), (c.channel || '').toLowerCase().replace(/_/g, ' ')].filter((a) => a && a.length > 1);
    let pos = -1;
    for (const a of aliases.sort((x, y) => y.length - x.length)) {
      const re = new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      const m = re.exec(t);
      if (m) { pos = m.index; break; }
    }
    if (pos >= 0) hits.push({ id: c.id, pos });
  }
  return hits.sort((a, b) => a.pos - b.pos).map((h) => h.id);
}

function findOwners(t, owners) {
  return owners.filter((o) => {
    const parts = o.name.toLowerCase().split(/\s+/);
    return parts.some((p) => p.length > 2 && new RegExp(`\\b${p}\\b`).test(t)) || new RegExp(`\\b${o.id.toLowerCase()}\\b`).test(t);
  }).map((o) => o.id);
}

function findMetrics(t) {
  const out = [];
  for (const m of METRICS) { const x = m.re.exec(t); if (x) out.push({ ...m, pos: x.index }); }
  // Prefer specific cost metrics over the generic "cost" → spend.
  let res = out;
  if (res.some((m) => ['cpv', 'cpr', 'cpi'].includes(m.key))) res = res.filter((m) => m.key !== 'spend');
  if (res.some((m) => m.key === 'show_rate')) res = res.filter((m) => !['visitors', 'registrations'].includes(m.key));
  if (res.some((m) => m.key === 'reg_rate')) res = res.filter((m) => m.key !== 'registrations');
  if (res.some((m) => m.key === 'cpv')) res = res.filter((m) => m.key !== 'visitors');
  if (res.some((m) => m.key === 'cpr')) res = res.filter((m) => m.key !== 'registrations');
  if (res.some((m) => m.key === 'opt_out_rate' || m.key === 'cancel_rate' || m.key === 'confirm_rate')) res = res.filter((m) => m.key !== 'confirmed');
  return res.sort((a, b) => a.pos - b.pos);
}

function mkDate(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }

function parseOneDate(s, year = 2025) {
  s = s.trim();
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return mkDate(+m[1], +m[2], +m[3]);
  m = new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(${MON_RE})\\b(?:\\s+(\\d{4}))?`).exec(s);
  if (m) return mkDate(m[3] ? +m[3] : year, MONTHS[m[2].slice(0, 3) === 'sep' ? 'sep' : m[2]] || MONTHS[m[2].slice(0, 3)], +m[1]);
  m = new RegExp(`(${MON_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`).exec(s);
  if (m) return mkDate(m[3] ? +m[3] : year, MONTHS[m[1]] || MONTHS[m[1].slice(0, 3)], +m[2]);
  m = /\b(\d{1,2})[/](\d{1,2})(?:[/](\d{2,4}))?\b/.exec(s);
  if (m) return mkDate(m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : year, +m[2], +m[1]);
  return null;
}

// Returns { asOf?, range?: {from,to,label} }
function findDates(t, ctx) {
  const { addDays, asOf: curAsOf, eventStart, eventEnd } = ctx;
  const out = {};
  const D = `(\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?\\s*(?:of\\s+)?(?:${MON_RE})(?:\\s+\\d{4})?|(?:${MON_RE})\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?)`;
  let m = new RegExp(`(?:between|from)\\s+${D}\\s+(?:and|to|till|until|-)\\s+${D}`).exec(t);
  if (m) { const a = parseOneDate(m[1]), b = parseOneDate(m[2]); if (a && b) out.range = { from: a < b ? a : b, to: a < b ? b : a, label: `${a} to ${b}` }; }
  m = new RegExp(`\\b(?:as of|as on|on|by|at|snapshot(?: on| at| of)?|end of|till|until|up to|upto)\\s+${D}`).exec(t);
  if (m && !out.range) { const a = parseOneDate(m[1]); if (a) out.asOf = a; }
  if (!out.range && !out.asOf) {
    m = new RegExp(D).exec(t);
    if (m) { const a = parseOneDate(m[1]); if (a) out.asOf = a; }
  }
  if (!out.range) {
    m = new RegExp(`\\b(?:in|during|for|of|month of)\\s+(${MON_RE})\\b(?!\\s*\\d)`).exec(t) || new RegExp(`\\b(${MON_RE})\\b(?!\\s*\\d)`).exec(t);
    if (m && !out.asOf && !/\bmay (i|we|you)\b/.test(t)) {
      const mo = MONTHS[m[1]] || MONTHS[m[1].slice(0, 3)];
      if (mo && !(m[1] === 'may' && !/\bin may\b|\bmay 20|\bduring may\b/.test(t))) out.range = { from: mkDate(2025, mo, 1), to: mkDate(2025, mo, lastDay(2025, mo)), label: m[1][0].toUpperCase() + m[1].slice(1) + ' 2025' };
    }
  }
  m = /\blast (\d{1,2}) days\b/.exec(t) || (/\blast (week|fortnight|month)\b/.test(t) ? [null, { week: 7, fortnight: 14, month: 30 }[/\blast (week|fortnight|month)\b/.exec(t)[1]]] : null);
  if (m && !out.range) { const n = +m[1]; out.range = { from: addDays(curAsOf, -n + 1), to: curAsOf, label: `last ${n} days to ${curAsOf}` }; }
  if (/\b(event days?|during the (event|fest)|festival days?)\b/.test(t) && !out.range) out.range = { from: eventStart, to: eventEnd, label: 'event days' };
  if (/\bday ?1\b|\bfirst day\b/.test(t) && !out.range) out.range = { from: eventStart, to: eventStart, label: 'event day 1' };
  if (/\bday ?2\b|\bsecond day\b/.test(t) && !out.range) out.range = { from: eventEnd, to: eventEnd, label: 'event day 2' };
  if (/\b(before|ahead of) the (event|fest)\b|\bpre[- ]event\b/.test(t) && !out.asOf && !out.range) out.asOf = addDays(eventStart, -1);
  return out;
}

function findAmount(t) {
  const m = /(?:₹|rs\.?|inr)?\s*(\d+(?:[.,]\d+)*)\s*(k|thousand|lakh|lakhs|l|lac)?\b/.exec(t.replace(/(\d),(\d)/g, '$1$2'));
  if (!m) return null;
  let v = parseFloat(m[1]);
  if (m[2] && /^k|thousand/.test(m[2])) v *= 1000;
  if (m[2] && /^l/.test(m[2])) v *= 100000;
  return v >= 100 ? Math.round(v) : null;
}
function findAllAmounts(t) {
  const out = []; const re = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(k|thousand|lakh|lakhs|lac)?\b/g; let m;
  const s = t.replace(/(\d),(\d)/g, '$1$2');
  while ((m = re.exec(s))) { let v = parseFloat(m[1]); if (m[2] && /^k|thousand/.test(m[2])) v *= 1000; if (m[2] && /^l/.test(m[2])) v *= 100000; if (v >= 100 && !/^20\d\d$/.test(m[1])) out.push(Math.round(v)); }
  return out;
}
function findPercent(t) { const m = /(\d+(?:\.\d+)?)\s*(%|percent|pct)/.exec(t); return m ? parseFloat(m[1]) / 100 : null; }
function findTaskIds(t) { const out = []; const re = /(?:task|#)\s*#?(\d+)/g; let m; while ((m = re.exec(t))) out.push(+m[1]); return out; }
function findSelection(t) {
  const m = /\b(?:only|just)?\s*(?:#|number|no\.?|item|task|option)?s?\s*((?:\d+\s*(?:,|and|&)?\s*)+)\b/.exec(t);
  if (!m) return null;
  const nums = (m[1].match(/\d+/g) || []).map(Number).filter((n) => n > 0 && n < 20);
  return nums.length ? nums : null;
}

const has = (t, re) => re.test(t);

const UNANSWERABLE = [
  { re: /\b(age|ages|gender|male|female|women|men|year of study|first[- ]year|final[- ]year|demograph\w*|income|religion|caste)\b/, what: 'demographics (age, gender, year of study)', why: 'People records only carry an ID, display name, person type, first-seen time, first-touch source and campaign.' },
  { re: /\b(which|what) (colleges?|universit\w*|institut\w*|schools?)\b(?! partner)|\bcollege names?\b|\bfrom which college\b|\bcollege[- ]wise\b|\bper college\b|\beach college\b/, what: 'college/institution of each person', why: 'College Partnerships is tracked as one campaign; there is no institution field on people, registrations or check-ins.' },
  { re: /\b(city|cities|location|geograph\w*|pin ?code|district|where (do|did) (they|people|attendees|visitors) (come from|live))\b/, what: 'attendee geography', why: 'No location fields exist in any sheet.' },
  { re: /\b(revenue|ticket (price|sales)|profit|roi|return on|ltv|lifetime value|sponsor\w*|food (stall|sales)|merch\w*)\b/, what: 'revenue, ticket price or ROI', why: 'The attendee dataset has spend but no revenue/price; sponsorship is a different dataset (Challenge B).' },
  { re: /\b(satisf\w*|nps|net promoter|feedback|rating|review|liked|enjoy\w*|sentiment|happy)\b/, what: 'attendee satisfaction / NPS', why: 'No survey or feedback data was collected.' },
  { re: /\b(creative|ad copy|headline|which (post|ad|reel|video)|thumbnail|caption|a\/b test|variant)\b/, what: 'creative-level ad performance', why: 'Daily marketing is aggregated per campaign per day; there is no ad/creative identifier.' },
  { re: /\b(competitor\w*|other fests?|mood indigo|techfest|rival)\b/, what: 'competitor data', why: 'The dataset only covers CampusFest 2025.' },
  { re: /\b(weather|rain|traffic jam|holiday|exam\w*)\b/, what: 'external factors (weather, exams, holidays)', why: 'No external calendar or weather data is included.' },
  { re: /\b(device|mobile|desktop|browser|ios|android)\b/, what: 'device/browser breakdown', why: 'Web analytics are aggregated without device dimensions.' },
  { re: /\b(2024|last year|previous (edition|year)|last edition|year over year|yoy|vs last year)\b/, what: 'other editions/years', why: 'Records cover only 15 Jan – 20 Apr 2025 (one edition).' },
  { re: /\b(hourly ad|time of day (ad|post)|email open time|which email)\b/, what: 'message-level email/ad timing', why: 'Nurture emails are logged as sent/opened/clicked events without a message or template ID.' },
];

function detectUnanswerable(t) { return UNANSWERABLE.filter((u) => u.re.test(t)); }

function classify(t, ent, state) {
  const s = (name, score) => ({ name, score });
  const c = [];
  const nCamp = ent.campaigns.length;
  if (/^\s*(hi|hello|hey|yo|namaste|good (morning|evening|afternoon))\b[ !.]*$/.test(t.trim() + ' ')) c.push(s('greet', 10));
  if (/^\s*(hi|hello|hey)?\s*(how are you|how're you|how r u|how do you do|how is it going|how's it going|what's up|sup|who are you|what are you|are you (a bot|human|ai|real)|thanks?|thank you|thx|cool|great|nice|awesome|bye|goodbye|see you|good night)\b[\w ?!.']{0,20}$/.test(t)) c.push(s('smalltalk', 11));
  if (has(t, /\b(help|what can you (do|answer)|capabilities|how do i use|examples?)\b/)) c.push(s('help', 6));
  if (state.pending && has(t, /^\s*(yes|yep|yeah|y|ok|okay|sure|confirm\w*|go ahead|do it|create (it|them|all|those|these)|approve\w*|sounds good|please do|add (them|it|all))\b/)) c.push(s('confirm', 12));
  if (state.pending && has(t, /^\s*(no|nope|n|cancel|discard|don't|do not|skip|never mind|nevermind|reject)\b/)) c.push(s('reject', 12));
  if (state.pending && ent.selection && has(t, /\b(only|just|create|add|confirm)\b/)) c.push(s('confirm', 11));
  if (!state.pending && has(t, /^\s*(yes|yep|yeah|y|ok|okay|sure|confirm|go ahead|do it|no|nope|cancel)\s*[.!]*\s*$/)) c.push(s('confirm', 12));
  if (has(t, /\b(mark|set|move|change|update)\b.*\b(task|#\d)/) || has(t, /\btask\s*#?\d+\b.*\b(done|complete|in progress|blocked|todo|to do)\b/)) c.push(s('task_update', 9));
  if (has(t, /\b(create|add|make|log|raise|assign|schedule)\b.*\b(tasks?|to-?dos?|action items?|ticket)\b/) || has(t, /\b(turn|convert|put)\b.*\b(into|as|to)\b.*\b(tasks?|action)/) || has(t, /\bremind (me|us|\w+) to\b/)) c.push(s('task_create', 9));
  if (has(t, /\b(list|show|what|which|any|how many|pending|open|overdue|my)\b.*\b(tasks|to-?dos|action items|backlog)\b/) || has(t, /\btasks? (for|of|assigned|owned)\b/) || has(t, /\boverdue\b/)) c.push(s('task_list', has(t, /^\s*(show|list|view|display|what are|which are)\b/) ? 10 : 7));
  if (has(t, /\b(what if|what happens if|if we (move|moved|shift|shifted|reallocat\w*|cut|stop|stopped|cancel\w*|had)|simulate|scenario|impact of (moving|shifting|cutting))\b/) || (has(t, /\b(move|shift|reallocat\w*|transfer)\b/) && ent.amounts.length)) c.push(s('whatif', 8));
  if (has(t, /\b(compare|comparison|versus|vs\.?|better than|worse than|difference between)\b/) && nCamp >= 2) c.push(s('compare', 8));
  if (has(t, /\b(compare|comparison|versus|vs\.?)\b/) && nCamp < 2 && !has(t, /\b(target|goal|plan)\b/)) c.push(s('rank', 5));
  if (has(t, /\b(which|what|top|bottom|best|worst|highest|lowest|most|least|rank\w*|leaderboard|leading|cheapest|most expensive|efficient|inefficient)\b/) && (ent.metrics.length || has(t, /\b(campaigns?|channels?|best|worst|efficient|perform\w*)\b/)) && nCamp <= 1) c.push(s('rank', 6));
  if (has(t, /\b(why|bottleneck|diagnos\w*|root cause|what went wrong|problem|issue|leak\w*|miss(ed)?|fall short|fell short|underperform\w*|struggl\w*|gap|behind|blocker|holding .* back|weak\w*)\b/)) c.push(s('diagnose', 6 + (nCamp ? 1 : 0)));
  if (has(t, /\b(recommend\w*|suggest\w*|should (we|i)|what (to|do we|should we) do|next steps?|action plan|plan|prioriti\w*|where (to|should we) (spend|invest|put)|how (to|can we|do we) (improve|increase|grow|hit|reach|boost|get more|fix)|double down|allocat\w*|optimi[sz]\w*|scale|stop|kill)\b/)) c.push(s('recommend', 6));
  if (has(t, /\b(how are we doing|overview|summary|summari[sz]e|status|overall|health|dashboard|kpis?|scorecard|target|goal|on track|progress|did we (hit|meet|reach|achieve)|performance so far|big picture)\b/)) c.push(s('overview', has(t, /\b(how are we doing|on track|vs\.? (the )?(target|goal|plan)|against (the )?(target|goal|plan)|overview|summary|big picture)\b/) ? 7 : 5));
  if (has(t, /\b(trend|weekly|by week|per week|over time|daily|by day|per day|peak (week|day)|timeline|momentum|pace|velocity|projection|forecast|project\w*|will we)\b/)) c.push(s('trend', 6));
  if (has(t, /\b(gate|check-?ins?|entry|entries|queue|denied|pending|scanner|manual check|peak hour|busiest|rush|both days|walk-?ins?|capacity)\b/)) c.push(s('ops', 6));
  if (has(t, /\b(email|nurture|brochure|question|engagement|signal|lead time|early registr\w*|late registr\w*|predict\w*|leading indicator)\b/)) c.push(s('engagement', 7));
  if (has(t, /\b(funnel|stage|drop[- ]?off)\b/)) c.push(s('funnel', 6));
  if (has(t, /\b(how (is|did|does)|tell me about|details?|deep dive|performance of|doing|breakdown)\b/) && nCamp === 1) c.push(s('campaign', 7));
  if (nCamp === 1 && !c.some((x) => ['compare', 'whatif', 'task_create', 'task_list', 'task_update'].includes(x.name))) c.push(s('campaign', 4));
  if (has(t, /\b(owner|owners|who owns|who is responsible|team|people on)\b/) || (ent.owners.length && !c.length)) c.push(s('owners', 5));
  if (has(t, /\b(how (many|much)|what('s| is| was| were)?|total|number of|count)\b/) && ent.metrics.length) c.push(s('metric', 5));
  if (has(t, /\b(definition|define|what does .* mean|how (do|did) you (calculate|compute|define)|methodology|formula|explain (the )?(metric|calculation)|dedup\w*|attribution)\b/)) c.push(s('method', 8));
  if (has(t, /^\s*(why|how come)\s*\??\s*$/) && state.lastIntent) c.push(s('diagnose', 9));
  if (has(t, /^\s*(and|what about|how about|same for|and for|now)\b/) && state.lastIntent) c.push(s('followup', 8));
  c.sort((a, b) => b.score - a.score);
  return c;
}

function extract(text, ctx) {
  const t = norm(text);
  return {
    t,
    campaigns: findCampaigns(t, ctx.campaigns),
    owners: findOwners(t, ctx.owners),
    metrics: findMetrics(t),
    dates: findDates(t, ctx),
    amount: findAmount(t),
    amounts: findAllAmounts(t),
    percent: findPercent(t),
    taskIds: findTaskIds(t),
    selection: findSelection(t),
    unanswerable: detectUnanswerable(t),
  };
}

module.exports = { extract, classify, METRICS, norm, parseOneDate };
