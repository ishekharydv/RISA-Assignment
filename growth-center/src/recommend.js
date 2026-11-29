'use strict';
// Recommendation engine: turns the computed metrics into ranked, quantified growth strategies.
// Each strategy carries what it does, data-backed evidence, calculation/assumptions, expected impact,
// approximate budget, timeline, KPI, scale/fix/stop verdict, and draft tasks for execution.
const { addDays, inr, pct } = require('./metrics');

const round = (x) => Math.round(x);

// Execution deadlines are real-world dates (today, IST), not the historical snapshot date,
// so tasks created from a recommendation are never born overdue.
function nextDue(m, days) {
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  return addDays(today, days);
}
const num = (x) => (Number.isFinite(x) ? x : 0);
const fmt = (x) => num(x).toLocaleString('en-IN');

function recommendations(m, { campaignId } = {}) {
  const recs = [];
  const C = m.campaigns;
  const by = (id) => C.find((c) => c.id === id);
  const post = m.phase !== 'pre-event';
  const costKey = post && m.totals.visitors_attributed > 0 ? 'cpv' : 'cpr';
  const blendedCost = m.blended[costKey] || 142;
  const showAssume = m.rates.show_rate || m.projection.show_rate_assumption || 0.73;
  const COST = costKey.toUpperCase();
  // Pre-event, per-campaign CPV/show rate don't exist yet: use the phase's cost metric and the plan's
  // show-rate assumption instead of hard-coded post-event figures (which would leak future data).
  const unitCost = (c, fb) => (c && Number.isFinite(c[costKey]) && c[costKey] > 0 ? c[costKey] : fb);
  const showOf = (c) => (c && Number.isFinite(c.show_rate) && c.show_rate > 0 ? c.show_rate : showAssume);

  const c01 = by('C01'); // Campus Ambassadors
  const c03 = by('C03'); // Creator Partners
  const c04 = by('C04'); // College Partnerships
  const c05 = by('C05'); // Student Referrals

  // 1. College Wars
  {
    const group = [c01, c04, c05].filter(Boolean);
    const grpSpend = group.reduce((a, c) => a + Math.max(0, num(c.spend)), 0);
    const grpRegs = group.reduce((a, c) => a + num(c.registrations), 0);
    const grpVis = group.reduce((a, c) => a + num(c.visitors), 0);
    const grpCpv = post && grpVis > 0 ? grpSpend / grpVis : grpRegs > 0 ? grpSpend / (grpRegs * showAssume) : blendedCost;
    const grpShow = grpRegs > 0 ? grpVis / grpRegs : showAssume;
    const baseOutcome = post ? grpVis : round(grpRegs * showAssume);
    const liftVis = round(baseOutcome * 0.125);

    recs.push({
      id: 'college-wars',
      priority: 1,
      type: 'growth',
      title: '1. College Wars (Partnerships + Ambassadors + Referrals Leaderboard)',
      verdict: 'SCALE',
      what_it_does: 'Combine College Partnerships (C04), Campus Ambassadors (C01), and Student Referrals (C05) into a unified competitive channel. Give each college a unique referral code/link, publish a live leaderboard of registrations and verified attendees by college, and award small incentives to top-performing colleges and ambassadors.',
      evidence: `C01 + C04 + C05 together spent ${inr(grpSpend)} (${pct(grpSpend / Math.max(1, num(m.totals.spend)))} of total spend) to generate ${fmt(grpRegs)} registrations and ${post ? `${fmt(grpVis)} verified visitors (${pct(grpShow)} show rate)` : `CPR ${inr(grpRegs ? grpSpend / grpRegs : 0)}`} at ${inr(grpCpv)} effective ${post ? 'CPV' : 'expected CPV'} vs ${inr(blendedCost)} blended ${costKey.toUpperCase()}.`,
      calculation: `Applying a conservative +12.5% competitive-gamification lift on the combined ${fmt(baseOutcome)} ${post ? 'visitor' : 'expected visitor'} base yields ≈ +${liftVis} verified visitors with ₹15,000 incremental incentive spend.`,
      impact: `≈ +${liftVis} verified visitors (+10–15% lift on C01+C04+C05 base) while holding combined CPV well below blended ${inr(blendedCost)}.`,
      budget: `${inr(grpSpend)} existing C01+C04+C05 allocation + ₹15,000 reward pool (funded by trimming high-CPV channels)`,
      timeline: '2–3 weeks setup (tracking + leaderboard), then ongoing through event day',
      kpi: `Combined CPV ≤ ${inr(Math.min(90, blendedCost * 0.65))}; ≥ 20 active colleges on leaderboard; ≥ 25% of referrals from top 10 colleges`,
      campaign_ids: group.map((c) => c.id),
      tasks: [
        {
          title: 'Launch College Wars: unique college referral codes & live leaderboard',
          campaign_id: c04 ? c04.id : null,
          priority: 'high',
          due_date: nextDue(m, 5),
          kpi: '20+ colleges with active referral codes & live leaderboard',
          action_items: [
            'Generate unique referral codes/links for each partner college',
            'Build live college leaderboard tracking registrations and verified check-ins',
            'Define tiered rewards for top 5 colleges and top ambassadors',
          ],
        },
        {
          title: 'Unify C01 Ambassadors & C05 Referrals under College Wars cadence',
          campaign_id: c01 ? c01.id : null,
          priority: 'high',
          due_date: nextDue(m, 7),
          kpi: `Combined CPV ≤ ${inr(Math.min(90, blendedCost * 0.65))}`,
          action_items: [
            'Brief campus ambassadors on weekly college-vs-college standings',
            'Send weekly leaderboard updates to drive peer competition',
          ],
        },
      ],
    });
  }

  // 2. Show-Up Engine
  {
    const curShow = m.rates.show_rate || 0.73;
    const targetShow = Math.max(0.78, Math.min(0.85, curShow + 0.05));
    const liftPts = Math.max(0.04, targetShow - curShow);
    const baseRegs = num(post ? m.totals.registrations : m.projection.projected_registrations);
    const liftVis = round(baseRegs * liftPts);
    const notConverted = (m.totals.waitlisted || 0) + (m.totals.interested || 0);
    const qAtt = (m.engagement.by_signal.event_question_submitted || {}).attendance;

    recs.push({
      id: 'showup-engine',
      priority: 2,
      type: 'conversion',
      title: '2. Show-Up Engine (WhatsApp Confirmation, Reminders & Waitlist Release)',
      verdict: 'SCALE',
      what_it_does: 'Convert existing registrations into actual verified attendees using instant WhatsApp confirmation, calendar invites, "who are you coming with?" social prompts, T-7/T-1/day-of reminders, social proof, and automated waitlist release.',
      evidence: post
        ? `Current show rate is ${pct(curShow)} (${fmt(m.totals.visitors_registered)} of ${fmt(m.totals.registrations)} registrants). ${num(notConverted)} waitlisted/interested registrants had 0% attendance, and ${num(m.totals.cancelled)} cancelled. ${qAtt ? `High-intent registrants (submitted question) attended at ${pct(qAtt)} vs ${pct(m.engagement.base_attendance)} baseline.` : ''}`.trim()
        : `Pre-event: plan assumes a ${pct(curShow)} show rate on ${fmt(baseRegs)} projected registrations. ${num(notConverted)} registrants are still waitlisted/interested and ${num(m.totals.cancelled)} have cancelled — every one of them is at risk of not attending without confirmation nudges.`,
      calculation: `Lifting registration-to-attendance from ${pct(curShow)} toward ${pct(targetShow)} (+${(liftPts * 100).toFixed(1)} pts) across ${fmt(baseRegs)} registrations adds ≈ +${liftVis} verified visitors with zero new top-of-funnel ad spend.`,
      impact: `≈ +${liftVis} verified visitors by pushing registration-to-attendance from ${pct(curShow)} toward ${pct(targetShow)}.`,
      budget: '₹10,000–₹15,000 (WhatsApp Business API messages & calendar/reminder automation)',
      timeline: '1 week to configure; active from T-14 through event day',
      kpi: `Show rate ≥ ${pct(targetShow)}; confirmed share ≥ 90% by T-3 days; waitlist conversion ≥ 50%`,
      campaign_ids: [],
      tasks: [
        {
          title: 'Deploy Show-Up Engine: WhatsApp confirmations, calendar invites & T-7/T-1/T-0 nudges',
          priority: 'high',
          due_date: nextDue(m, 4),
          kpi: `Show rate from ${pct(curShow)} to ≥ ${pct(targetShow)}`,
          action_items: [
            'Send instant WhatsApp confirmation + .ics calendar invite on registration',
            'Add "Who are you coming with?" prompt to trigger group commitment',
            'Schedule T-7, T-1, and day-of QR pass reminders with social proof',
            'Auto-release waitlisted seats 72h prior as cancellations occur',
          ],
        },
      ],
    });
  }

  // 3. 10-College Blitz
  {
    const c04Show = showOf(c04);
    const c04Cpv = unitCost(c04, blendedCost);
    const c04RegRate = (c04 && c04.reg_rate) || 0;
    const pilotRegs = 12 * 25; // 12 colleges midpoint (10-15) x 25 regs
    const pilotVis = round(pilotRegs * c04Show);

    recs.push({
      id: 'college-blitz',
      priority: 3,
      type: 'growth',
      title: '3. 10-College Blitz (Concentrated Pilot in 10–15 High-Potential Colleges)',
      verdict: 'PILOT → SCALE',
      what_it_does: 'Select 10–15 high-potential colleges and run a concentrated activation: 2 ambassadors per college, student clubs, WhatsApp groups, college-specific referral codes, and a small on-ground/digital activation. Run as a measured pilot and scale only winning colleges.',
      evidence: `College Partnerships (C04) is our highest-converting large channel: ${pct(c04RegRate)} reg rate, ${pct(c04Show)} ${post ? '' : 'planned '}show rate, and ${inr(c04Cpv)} ${COST} vs ${inr(blendedCost)} blended. Concentrated campus density outperforms broad outreach.`,
      calculation: `Pilot of 12 colleges × 25 registrations/college = ${pilotRegs} registrations; at C04's ${pct(c04Show)} show rate that yields ≈ +${pilotVis} verified visitors at ~₹22,000 total pilot spend (~₹${round(22000 / Math.max(1, pilotVis))} CPV).`,
      impact: `≈ +${pilotVis} verified visitors in the pilot phase; winning colleges can be scaled 2–3× while pausing non-performers.`,
      budget: '₹20,000–₹25,000 total pilot (~₹1,500–₹2,000 per college across 10–15 colleges)',
      timeline: '2-week concentrated pilot + 1-week CPV/attendance review before scaling winners',
      kpi: `≥ 25 registrations/college; pilot CPV ≤ ₹95; show rate ≥ 80%`,
      campaign_ids: [c04 ? c04.id : 'C04', c01 ? c01.id : 'C01'].filter(Boolean),
      tasks: [
        {
          title: 'Run 10-College Blitz pilot across 10–15 target colleges',
          campaign_id: c04 ? c04.id : null,
          priority: 'high',
          due_date: nextDue(m, 6),
          kpi: '≥ 25 registrations/college at CPV ≤ ₹95',
          action_items: [
            'Shortlist 10–15 high-potential colleges and assign 2 ambassadors each',
            'Partner with 1–2 active student clubs and campus WhatsApp groups per college',
            'Issue college-specific referral codes and track CPV & attendance after 14 days',
          ],
        },
      ],
    });
  }

  // 4. Performance Creator Pilot
  {
    const c03Spend = num(c03 && c03.spend);
    const c03Cpv = unitCost(c03, blendedCost);
    const c03Show = showOf(c03);
    const c03Opt = num(c03 && c03.opt_out_rate);
    const cutAmt = round(c03Spend * 0.6);
    const pilotBudget = 18000;
    const targetCpv = round(blendedCost);
    const expectedVis = round(pilotBudget / Math.max(50, targetCpv));

    recs.push({
      id: 'creator-pilot',
      priority: 4,
      type: 'budget',
      title: '4. Performance Creator Pilot (Replace Flat-Fee Creators with Verified-Conversion Payouts)',
      verdict: 'FIX / STOP FLAT-FEE',
      what_it_does: 'Reduce reliance on flat-fee creators (C03) and test a smaller creator budget where payouts/rewards are tied directly to verified registrations or verified attendance. Scale only if CPV is substantially better than current creator CPV.',
      evidence: `Creator Partners (C03) spent ${inr(c03Spend)} at ${inr(c03Cpv)} ${COST} (${(c03Cpv / Math.max(1, blendedCost)).toFixed(2)}× blended ${inr(blendedCost)})${post ? `, with only ${pct(c03Show)} show rate` : ''} and ${pct(c03Opt)} opt-out rate.`,
      calculation: `Cutting flat-fee C03 spend by 60% frees ${inr(cutAmt)}. Reinvesting ${inr(pilotBudget)} into performance-only creator payouts capped at ≤ ${inr(targetCpv)} ${COST} yields ≈ ${expectedVis} ${post ? 'verified visitors' : 'registrations'} at a fraction of the current creator ${COST}.`,
      impact: `${cutAmt >= pilotBudget ? `Saves ${inr(cutAmt - pilotBudget)} net budget` : `Costs ${inr(pilotBudget - cutAmt)} more than the cut frees`} while moving creator ${COST} from ${inr(c03Cpv)} toward ≤ ${inr(targetCpv)}.`,
      budget: `₹15,000–₹20,000 performance test pool (funded by cutting 50–70% of flat-fee C03 spend)`,
      timeline: '2–3 week pilot; stop or scale based on verified-attendance CPV',
      kpi: `Creator ${COST} ≤ ${inr(Math.min(150, c03Cpv * 0.5))}; 100% of pilot payouts tied to verified registrations/attendance`,
      campaign_ids: c03 ? [c03.id] : [],
      tasks: [
        {
          title: 'Cut flat-fee C03 creator spend & launch Performance Creator Pilot',
          campaign_id: c03 ? c03.id : null,
          priority: 'high',
          due_date: nextDue(m, 3),
          kpi: `Creator CPV ≤ ${inr(Math.min(150, c03Cpv * 0.5))}`,
          action_items: [
            'Pause flat-fee creator renewals in C03',
            'Onboard 5–8 student/campus creators on CPA/CPV payout tiers (verified reg + attendance bonus)',
            'Track per-creator CPV after 14 days; scale only creators below blended CPV',
          ],
        },
      ],
    });
  }

  // 5. Unlock the Festival
  {
    const curRegs = num(m.totals.registrations);
    const goalRegs = m.target.registration_goal || 3200;
    const c05Cpv = unitCost(c05, blendedCost);
    const c05Show = showOf(c05);
    const liftRegs = round(Math.max(150, curRegs * 0.12));
    const liftVis = round(liftRegs * c05Show);

    recs.push({
      id: 'unlock-festival',
      priority: 5,
      type: 'growth',
      title: '5. Unlock the Festival (Collective Milestone & Referral Unlocks)',
      verdict: 'SCALE',
      what_it_does: 'Introduce a collective milestone mechanic with a live progress counter: as students hit registration and referral milestones, unlock desirable rewards (artist/DJ reveal, limited merch, exclusive experience, or campus perk). Referrals are the primary way students push the counter to the next unlock.',
      evidence: `Registrations stand at ${fmt(curRegs)} vs goal ${fmt(goalRegs)} (${pct(curRegs / goalRegs)}). Student Referrals (C05) runs at ${inr(c05Cpv)} ${COST} (blended ${inr(blendedCost)}) with ${pct(c05Show)} ${post ? '' : 'planned '}      show rate — referred students arrive with a friend group, so milestone urgency compounds through existing networks.`,
      calculation: `Adding milestone urgency and shareable progress triggers an estimated +12–15% referral acceleration (≈ +${liftRegs} registrations × ${pct(c05Show)} show rate = +${liftVis} verified visitors) with minimal paid spend.`,
      impact: `≈ +${liftVis} verified visitors via organic/referral urgency without expanding paid ad budgets.`,
      budget: '₹10,000–₹15,000 (milestone reveal assets, merch/perk rewards)',
      timeline: '1 week to launch live counter & 3 milestone tiers; runs through event week',
      kpi: `Daily registration pace +15%; referral share of new registrations ≥ 25%; all 3 milestones unlocked`,
      campaign_ids: c05 ? [c05.id] : [],
      tasks: [
        {
          title: 'Launch Unlock the Festival: live milestone counter & referral unlock tiers',
          campaign_id: c05 ? c05.id : null,
          priority: 'medium',
          due_date: nextDue(m, 5),
          kpi: 'Daily reg pace +15%; ≥ 25% referral share',
          action_items: [
            'Define 3 collective milestones (e.g., headliner DJ reveal, merch drop, VIP lounge unlock)',
            'Add live progress bar on registration & referral confirmation screens',
            'Trigger WhatsApp/social share prompt after every referral toward the next unlock',
          ],
        },
      ],
    });
  }

  recs.sort((a, b) => a.priority - b.priority);
  // The UI and chatbot render the rank themselves, so drop the "N. " prefix to avoid "1. 1. …".
  recs.forEach((r, i) => { r.rank = i + 1; r.title = r.title.replace(/^\d+\.\s*/, ''); });
  if (campaignId) return recs.filter((r) => r.campaign_ids.includes(campaignId));
  return recs;
}

function campaignAdvice(m, c) {
  const post = m.phase !== 'pre-event';
  const costKey = post ? 'cpv' : 'cpr';
  const tips = {
    SCALE: [`Increase budget in 20–30% steps while ${costKey.toUpperCase()} stays ≤ ${inr(c[costKey] * 1.3)}`, 'Add capacity (more ambassadors/partners/referrers) rather than only money', `Guardrail: show rate ≥ ${pct((c.show_rate || 0.7) - 0.05)}`],
    MAINTAIN: ['Keep budget flat; run one optimisation test', `Promote to SCALE if ${costKey.toUpperCase()} falls below ${inr(m.blended[costKey] * 0.85)}`],
    FIX: ['Find the weakest stage (CTR → registration → show rate) and test one change for 7 days', `Stop if ${costKey.toUpperCase()} is still > ${inr(m.blended[costKey] * 1.4)} after the test`],
    CUT: ['Reduce budget 50–100%; keep only retargeting / high-intent segments', `Re-open only if a test cell shows ${costKey.toUpperCase()} ≤ ${inr(m.blended[costKey] * 1.2)}`],
    LEARN: ['Too little data for a verdict — run a capped test with a clear success threshold'],
    STOPPED: ['Campaign is stopped; no spend should be posted'],
  };
  return tips[c.decision] || [];
}

module.exports = { recommendations, campaignAdvice };
