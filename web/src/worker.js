// POP web backend: AI planner + agent, MCP server, waitlist, stats. Runs on Cloudflare Pages.
const MODEL = '@cf/openai/gpt-oss-20b';
const LIMITS = { perIp: 30, global: 350 };

export const ARTIFACTS = {
  intent: ['Intent brief', 'A short intent brief: primary intent, domain, subject, constraints, desired output, and for a venture the full end state (the 100), what exists today (the 0) and the first proof to earn (the 1). Under 300 words.', null],
  master: ['Project master doc', 'The project master doc. Cover all required sections concisely. Name the P&L owner, using "You" if unknown.', 'project_master_doc'],
  jtbd: ['Jobs to be done', 'The JTBD document: Overview, Jobs, Steps tagged N/A/P/O, Deliverables.', 'jtbd'],
  kpi: ['KPI framework', 'The KPI and tracking framework: north-star outcome, KPI table with baseline, target, source and cadence, milestones. Write "unknown" for baselines you were not given.', 'kpi_tracking'],
  diagram: ['Architecture diagram', 'Only a Mermaid flowchart of the system inside one ```mermaid fence, then three bullet points explaining it. Use "flowchart TD", short node ids, and put every node label in double quotes, like A["Label"].', null],
  build: ['Build guide', 'The build guide: Phase, then Task tagged [N/A/P/O], then subtasks with checkboxes and a "Done when" line. Phases PreD, D1, D2, D3, D4. Be specific and compact.', 'build_guide'],
  handoff: ['Execution handoff', 'The execution handoff: context, one copy-paste prompt for the agent that will build, guardrails (hard stops, confirm first, autonomous), abort conditions.', 'execution_handoff'],
  prd: ['PRD', 'A product requirements document: problem, solution, in scope, out of scope, success criteria, non-functional requirements, risks.', 'prd'],
};

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });
const day = () => new Date().toISOString().slice(0, 10);

async function readStats(env, d) { return (await env.POP_KV.get(`stats:${d}`, 'json')) || {}; }
async function bump(env, key) { const d = day(); const s = await readStats(env, d); s[key] = (s[key] || 0) + 1; await env.POP_KV.put(`stats:${d}`, JSON.stringify(s), { expirationTtl: 60 * 60 * 24 * 90 }); }

async function sha(text) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Daily caps keep the free hosted model free. Own-key users call their provider from the browser instead.
async function allow(request, env, kind) {
  const d = day();
  const ip = `ip:${d}:${await sha(d + (request.headers.get('cf-connecting-ip') || ''))}`;
  const used = Number(await env.POP_KV.get(ip)) || 0;
  if (used >= LIMITS.perIp) return 'You have used today\'s free runs. Add your own key in Settings, or come back tomorrow.';
  const stats = await readStats(env, d);
  if ((stats.ai || 0) >= LIMITS.global) return 'Today\'s free capacity is used up. Add your own key in Settings, or come back tomorrow.';
  stats.ai = (stats.ai || 0) + 1; stats[kind] = (stats[kind] || 0) + 1;
  await env.POP_KV.put(ip, String(used + 1), { expirationTtl: 60 * 60 * 26 });
  await env.POP_KV.put(`stats:${d}`, JSON.stringify(stats), { expirationTtl: 60 * 60 * 24 * 90 });
  return null;
}

export function buildMessages(body) {
  const clip = (s, n) => String(s ?? '').slice(0, n);
  if (body.kind === 'chat') {
    const history = (Array.isArray(body.messages) ? body.messages : []).slice(-16)
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: clip(m.content, 4000) }));
    return [{ role: 'system', content: 'You are POP, a project planning agent. Interview the user one question at a time (outcome, how it works when running, tools, what exists, unknowns), skipping what they already answered. Keep replies short and ask exactly one question per reply, in plain sentences with no headings or lists. You cannot browse, send or deploy anything: say so if asked. Never invent facts about their business. After you have enough, give a short summary with the first three actions and tell them to press "Turn chat into package".' }, ...history];
  }
  const a = ARTIFACTS[body.artifact];
  if (!a) return null;
  const template = a[2] ? `\n\nFollow the structure of this template, filling every field with project specifics and dropping rows that do not apply:\n\n${TEMPLATES[a[2]].slice(0, 5000)}` : '';
  const answers = Object.entries(body.answers || {}).filter(([, v]) => String(v).trim()).map(([k, v]) => `${clip(k, 80)}: ${clip(v, 1500)}`).join('\n');
  return [
    { role: 'system', content: `You are POP (Project Output Planner). Write one finished project document in Markdown. Today is ${day()}. Use only facts the user gave. Label anything else as an assumption, and write "unknown" for missing numbers. Put "(proposed)" after every target, date or tool choice that the user did not give. Never invent people, research, prices or statistics. No preamble.` },
    { role: 'user', content: `PROJECT\n${clip(body.ask, 4000)}\n\n${answers ? `INTERVIEW\n${answers}\n\n` : ''}WRITE: ${a[1]}${template}` },
  ];
}

async function ai(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'Bad request' }, 400);
  const messages = buildMessages(body);
  if (!messages) return json({ error: 'Unknown artifact' }, 400);
  if (!String(body.kind === 'chat' ? messages.at(-1)?.content : body.ask || '').trim()) return json({ error: 'Describe your project first.' }, 400);
  if (body.messagesOnly) return json({ messages }); // own-key mode: the browser sends these to its provider
  const blocked = await allow(request, env, body.kind === 'chat' ? 'chat' : `doc_${body.artifact}`);
  if (blocked) return json({ error: blocked }, 429);
  try {
    const stream = await env.AI.run(MODEL, { messages, stream: true, max_tokens: body.kind === 'chat' ? 900 : 3500, temperature: 0.4, reasoning_effort: 'low' });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  } catch (e) {
    console.error(e.message);
    return json({ error: 'The free model is busy or out of capacity today. Try again, or add your own key in Settings.' }, 503);
  }
}

// ---- MCP ----
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
function tools() {
  return [
    { name: 'get_pop_playbook', title: 'Get the POP playbook', description: 'Use when the user wants to start, scope or plan a project (for example "POP" or "start a project"). Returns the POP method: interview questions, steps, artifacts and guardrails. Follow it with the user.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: ANNOTATIONS },
    { name: 'get_pop_template', title: 'Get a POP artifact template', description: 'Returns one blank POP document template to fill in: build guide, execution handoff, JTBD, KPI tracking, PRD, project master doc, project overview or task export.', inputSchema: { type: 'object', properties: { template: { type: 'string', enum: Object.keys(TEMPLATES).sort() } }, required: ['template'], additionalProperties: false }, annotations: ANNOTATIONS },
  ];
}
function rpc(msg) {
  const { id, method, params } = msg ?? {};
  if (id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') return ok({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pop-project-planner', title: 'POP Project Planner', version: '1.0.0' }, instructions: 'When the user wants to plan a project, call get_pop_playbook and follow it. Fetch templates with get_pop_template as you write each document.' });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: tools() });
  if (method !== 'tools/call') return err(-32601, 'Method not found');
  const text = (t) => ok({ content: [{ type: 'text', text: t }] });
  if (params?.name === 'get_pop_playbook') return text(`${PLAYBOOK}\n\n---\nTemplates named in this playbook are available through the get_pop_template tool.`);
  if (params?.name === 'get_pop_template') {
    const t = params?.arguments?.template;
    if (Object.hasOwn(TEMPLATES, t)) return text(TEMPLATES[t]);
    return ok({ isError: true, content: [{ type: 'text', text: `Unknown template. Choose one of: ${Object.keys(TEMPLATES).sort().join(', ')}` }] });
  }
  return err(-32602, 'Unknown tool');
}
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization' };
async function mcp(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } });
  let body;
  try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400, CORS); }
  const replies = (Array.isArray(body) ? body : [body]).map(rpc).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(body) ? replies : replies[0], 200, CORS);
}

// ---- waitlist + owner dashboard ----
async function waitlist(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'Enter a valid email.' }, 400);
  const key = `wait:${email}`;
  if (!(await env.POP_KV.get(key))) {
    const d = day();
    if (((await readStats(env, d)).waitlist || 0) >= 200) return json({ error: 'Please try again tomorrow.' }, 429);
    await env.POP_KV.put(key, JSON.stringify({ email, at: new Date().toISOString(), note: String(body.note || '').slice(0, 300) }));
    await bump(env, 'waitlist');
  }
  return json({ ok: true });
}
async function stats(request, env) {
  if (!env.ADMIN_KEY || request.headers.get('authorization') !== `Bearer ${env.ADMIN_KEY}`) return json({ error: 'Wrong key' }, 401);
  const days = [];
  for (let i = 0; i < 14; i++) { const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); days.push({ day: d, ...(await readStats(env, d)) }); }
  const list = await env.POP_KV.list({ prefix: 'wait:', limit: 200 });
  const people = await Promise.all(list.keys.map((k) => env.POP_KV.get(k.name, 'json')));
  return json({ days, waitlist: people.filter(Boolean), limits: LIMITS, model: MODEL });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const post = request.method === 'POST';
    if (pathname === '/mcp') return mcp(request);
    if (pathname === '/api/ai' && post) return ai(request, env);
    if (pathname === '/api/waitlist' && post) return waitlist(request, env);
    if (pathname === '/api/stats') return stats(request, env);
    if (pathname === '/.well-known/openai-apps-challenge' && env.OPENAI_CHALLENGE) return new Response(env.OPENAI_CHALLENGE);
    return env.ASSETS.fetch(request);
  },
};
