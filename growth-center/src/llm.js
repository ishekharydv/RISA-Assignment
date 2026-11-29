'use strict';
// Optional Gemini integration. Used only for open-ended questions the deterministic engine
// cannot route. The model receives a compact JSON context computed from the database and is
// instructed to answer ONLY from it, to say so when the data cannot answer, and to propose
// tasks as structured JSON (which the app still asks the user to confirm before writing).
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.5-flash-lite,gemini-flash-lite-latest').split(',').map((s) => s.trim()).filter(Boolean);

function enabled() { return !!process.env.GEMINI_API_KEY; }

const SYSTEM = `You are the growth analyst inside CampusFest's Growth Command Center.
Rules:
1. Use ONLY the JSON data context provided. Never invent numbers, campaigns, people or fields.
2. If the context does not contain what is needed, say clearly "The dataset can't answer that" and explain which field is missing, then offer the closest proxy that IS in the data.
3. Be concise and quantitative (INR with ₹, percentages to one decimal). Use markdown; tables are welcome.
4. Visitors = unique external people with admitted+verified check-ins. Reach/impressions are anonymous counts, not people.
5. If you recommend concrete actions, also return them as tasks.
Respond as JSON: {"text": "<markdown answer>", "tasks": [{"title": "...", "campaign_id": "C0x or null", "owner_id": "T0x or null", "due_date": "YYYY-MM-DD", "priority": "low|medium|high|critical", "kpi": "..."}]}. tasks may be [].`;

async function answer(question, context, hist = []) {
  if (!enabled()) return null;
  const urlFor = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
  const contents = [
    ...hist.slice(-6).map((h) => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(h.content).slice(0, 1500) }] })),
    { role: 'user', parts: [{ text: `DATA CONTEXT (JSON):\n${JSON.stringify(context)}\n\nQUESTION: ${question}` }] },
  ];
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents, generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } });
  const deadline = Date.now() + 40000;
  try {
    let res = null;
    // Busy (429/5xx), retired (404) or slow models are skipped: try the main model, then each fallback
    for (const model of [MODEL, ...FALLBACKS.filter((f) => f !== MODEL)]) {
      const left = deadline - Date.now();
      if (left < 3000) break;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(15000, left));
      try {
        res = await fetch(urlFor(model), { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal, body });
        if (res.ok) break;
        console.warn(`Gemini ${model} returned ${res.status}${[404, 429, 500, 502, 503, 504].includes(res.status) ? ', trying next model' : ''}`);
        if (![404, 429, 500, 502, 503, 504].includes(res.status)) break;
      } catch (e) {
        console.warn(`Gemini ${model} ${e.name === 'AbortError' ? 'timed out' : e.message}, trying next model`);
        res = null;
      } finally { clearTimeout(timer); }
    }
    if (!res || !res.ok) return null;
    const j = await res.json();
    const txt = j.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
    try {
      const parsed = JSON.parse(txt);
      return { text: String(parsed.text || '').trim() || null, tasks: Array.isArray(parsed.tasks) ? parsed.tasks.filter((t) => t && t.title).slice(0, 5) : [] };
    } catch { return { text: txt.trim(), tasks: [] }; }
  } catch (e) {
    console.warn('Gemini unavailable:', e.message);
    return null;
  }
}

module.exports = { enabled, answer, MODEL };
