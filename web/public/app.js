import { marked } from 'https://cdn.jsdelivr.net/npm/marked@12.0.2/+esm';
import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3.1.6/+esm';
import { zipSync, strToU8 } from 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/+esm';

const $ = (id) => document.getElementById(id);
const DOCS = { intent: 'Intent brief', master: 'Project master doc', jtbd: 'Jobs to be done', kpi: 'KPI framework', diagram: 'Architecture diagram', build: 'Build guide', handoff: 'Execution handoff', prd: 'PRD' };
const Q = ['Outcome', 'Working model', 'Tools', 'Current knowledge', 'Knowledge gaps'];
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { $('err').textContent = 'Browser storage is full. Export a backup.'; } },
};
const fresh = () => ({ id: crypto.randomUUID(), ask: '', answers: {}, docs: {}, chat: [], at: Date.now() });
let projects = store.get('pop.projects', []);
let p = projects.find((x) => x.id === store.get('pop.current', null)) || fresh();
let shown = Object.keys(p.docs)[0], ctrl = null, mermaidLib;

function save() {
  p.at = Date.now();
  projects = [p, ...projects.filter((x) => x.id !== p.id)].filter((x) => x.ask || x.chat.length);
  store.set('pop.projects', projects); store.set('pop.current', p.id);
}

// ---- model calls (free hosted model, or the visitor's own OpenRouter key) ----
async function stream(body, onText, signal) {
  const own = store.get('pop.own', null);
  const post = (b) => fetch('/api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), signal });
  let res;
  if (own?.key) {
    const m = await (await post({ ...body, messagesOnly: true })).json();
    if (m.error) throw new Error(m.error);
    res = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${own.key}` }, body: JSON.stringify({ model: own.model, messages: m.messages, stream: true, max_tokens: 5000 }) });
  } else res = await post(body);
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error?.message || e.error || `Request failed (${res.status})`); }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', text = '', finish = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      try {
        const j = JSON.parse(data);
        finish = j.choices?.[0]?.finish_reason || finish;
        const t = j.choices?.[0]?.delta?.content ?? j.response ?? '';
        if (t) { text += t; onText(text); }
      } catch { /* partial keep-alive line */ }
    }
  }
  if (!text.trim()) throw new Error('The model returned nothing. Try again.');
  if (finish === 'length') { text += '\n\n_This document hit the length limit. Press "Rewrite this one" or use your own key for longer output._'; onText(text); }
  return text;
}

const html = (md) => DOMPurify.sanitize(marked.parse(md), { FORBID_TAGS: ['img', 'style', 'form'] });
async function render(final) {
  const md = p.docs[shown];
  $('doc').innerHTML = md ? html(md) : '<p class="mute">Your documents appear here.</p>';
  const blocks = $('doc').querySelectorAll('code.language-mermaid');
  if (final && blocks.length) {
    mermaidLib ||= (await import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/+esm')).default;
    mermaidLib.initialize({ startOnLoad: false, securityLevel: 'strict' });
    for (const code of blocks) {
      try {
        const { svg } = await mermaidLib.render(`m${Math.random().toString(36).slice(2)}`, code.textContent);
        const div = document.createElement('div'); div.className = 'mermaid'; div.innerHTML = svg; code.parentElement.replaceWith(div);
      } catch { code.parentElement.insertAdjacentHTML('afterend', '<p class="mute">This diagram has a syntax error. Press "Rewrite this one".</p>'); }
    }
    document.querySelectorAll('body > [id^="dm"]').forEach((n) => n.remove());
  }
}
function tabs() {
  $('doctabs').replaceChildren(...Object.keys(DOCS).filter((k) => k in p.docs).map((k) => {
    const b = document.createElement('button'); b.className = `tab${k === shown ? ' on' : ''}`; b.textContent = DOCS[k];
    b.onclick = () => { closeEdit(); shown = k; tabs(); render(true); }; return b;
  }));
}

async function write(keys) {
  $('err').textContent = ''; closeEdit(); ctrl = new AbortController();
  $('go').disabled = true; $('go').textContent = 'Writing…'; $('stop').classList.remove('hidden');
  const job = p;
  try {
    for (const k of keys) {
      const before = job.docs[k];
      shown = k; job.docs[k] = '_Writing…_'; tabs(); render();
      let last = 0;
      try {
        job.docs[k] = await stream({ artifact: k, ask: job.ask, answers: job.answers }, (t) => { job.docs[k] = t; if (shown === k && p === job && Date.now() - last > 150) { last = Date.now(); render(); } }, ctrl.signal);
      } catch (e) { if (before) job.docs[k] = before; else delete job.docs[k]; throw e; }
      if (p === job) { save(); if (shown === k) await render(true); }
    }
  } catch (e) {
    $('err').textContent = e.name === 'AbortError' ? 'Stopped.' : e.message;
    if (!(shown in p.docs)) shown = Object.keys(p.docs).at(-1);
    tabs(); render(true);
  }
  $('go').disabled = false; $('go').textContent = 'Write my package'; $('stop').classList.add('hidden');
}

function load() {
  $('ask').value = p.ask;
  Q.forEach((q, i) => ($(`q${i + 1}`).value = p.answers[q] || ''));
  shown = Object.keys(p.docs)[0]; closeEdit(); tabs(); render(true); chatLog();
}
function read() { p.ask = $('ask').value.trim(); Q.forEach((q, i) => (p.answers[q] = $(`q${i + 1}`).value.trim())); }

$('picks').innerHTML = Object.entries(DOCS).map(([k, v]) => `<label class="check"><input type="checkbox" value="${k}" ${k === 'prd' ? '' : 'checked'}>${v}</label>`).join('');
$('intake').onsubmit = (e) => {
  e.preventDefault(); read(); if (!p.ask) return;
  const keys = [...$('picks').querySelectorAll('input:checked')].map((c) => c.value);
  if (keys.length) { save(); write(keys); }
};
$('stop').onclick = () => ctrl?.abort();
$('new').onclick = () => { ctrl?.abort(); p = fresh(); store.set('pop.current', p.id); load(); };
$('redo').onclick = () => { if (shown && !$('go').disabled) { read(); write([shown]); } };
function closeEdit() { $('editor').classList.add('hidden'); $('doc').classList.remove('hidden'); $('edit').textContent = 'Edit'; }
$('edit').onclick = () => {
  if (!shown || $('go').disabled) return;
  if ($('editor').classList.contains('hidden')) { $('editor').value = p.docs[shown]; $('editor').classList.remove('hidden'); $('doc').classList.add('hidden'); $('edit').textContent = 'Save edit'; }
  else { p.docs[shown] = $('editor').value; save(); closeEdit(); render(true); }
};
const download = (name, data, type) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
const slug = () => (p.ask.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'project');
$('copy').onclick = async () => { if (shown) { await navigator.clipboard.writeText(p.docs[shown]); $('copy').textContent = 'Copied'; setTimeout(() => ($('copy').textContent = 'Copy'), 1500); } };
$('dl').onclick = () => shown && download(`${slug()}-${shown}.md`, p.docs[shown], 'text/markdown');
$('zip').onclick = () => {
  const files = Object.fromEntries(Object.entries(p.docs).map(([k, v]) => [`${DOCS[k].replaceAll(' ', '-')}.md`, strToU8(v)]));
  if (Object.keys(files).length) download(`pop-${slug()}.zip`, zipSync(files), 'application/zip');
};

// ---- agent chat ----
function bubble(role, text) {
  const d = document.createElement('div'); d.className = `msg ${role}`;
  if (role === 'user') d.textContent = text; else d.innerHTML = html(text);
  $('log').append(d); d.scrollIntoView({ block: 'nearest' }); return d;
}
function chatLog() { $('log').replaceChildren(); bubble('assistant', "I'm POP. What are you trying to build or get done?"); p.chat.forEach((m) => bubble(m.role, m.content)); }
$('chat').onsubmit = async (e) => {
  e.preventDefault(); const text = $('say').value.trim(); if (!text || $('send').disabled) return;
  const job = p; $('chaterr').textContent = ''; $('say').value = ''; $('send').disabled = true;
  job.chat.push({ role: 'user', content: text }); const u = bubble('user', text); const d = bubble('assistant', '…');
  try {
    const reply = await stream({ kind: 'chat', messages: job.chat }, (t) => (d.innerHTML = html(t)));
    job.chat.push({ role: 'assistant', content: reply }); if (p === job) save();
  } catch (err) { job.chat.pop(); u.remove(); d.remove(); $('say').value = text; $('chaterr').textContent = err.message; }
  $('send').disabled = false;
};
$('clearchat').onclick = () => { p.chat = []; save(); chatLog(); };
$('topack').onclick = () => {
  const mine = p.chat.filter((m) => m.role === 'user').map((m) => m.content);
  if (!mine.length) { $('chaterr').textContent = 'Answer a question or two first.'; return; }
  p.ask = `${mine[0]}\n\nPlanning conversation:\n${p.chat.map((m) => `${m.role === 'user' ? 'Me' : 'POP'}: ${m.content}`).join('\n')}`.slice(0, 4000);
  p.answers = {}; save(); load(); location.hash = 'plan';
};

// ---- projects, settings, views ----
function listProjects() {
  $('list').replaceChildren(...projects.map((x) => {
    const c = document.createElement('div'); c.className = 'card';
    const h = document.createElement('h3'); h.textContent = x.ask.slice(0, 70) || x.chat[0]?.content.slice(0, 70) || 'Untitled';
    const m = document.createElement('p'); m.textContent = `${Object.keys(x.docs).length} documents · ${new Date(x.at).toLocaleDateString()}`;
    const row = document.createElement('div'); row.className = 'row';
    for (const [label, fn] of [['Open', () => { p = x; store.set('pop.current', p.id); load(); location.hash = 'plan'; }], ['Delete', () => { if (!confirm('Delete this project?')) return; projects = projects.filter((y) => y.id !== x.id); store.set('pop.projects', projects); if (p.id === x.id) { p = fresh(); load(); } listProjects(); }]]) {
      const b = document.createElement('button'); b.className = 'btn alt'; b.textContent = label; b.onclick = fn; row.append(b);
    }
    c.append(h, m, row); return c;
  }));
  if (!projects.length) $('list').innerHTML = '<p class="mute">No saved projects yet.</p>';
}
$('export').onclick = () => download('pop-backup.json', JSON.stringify(projects), 'application/json');
$('import').onchange = async (e) => {
  try {
    const data = JSON.parse(await e.target.files[0].text());
    const ok = data.filter((x) => typeof x.id === 'string' && typeof x.ask === 'string' && x.docs && Array.isArray(x.chat));
    projects = [...ok, ...projects.filter((x) => !ok.some((y) => y.id === x.id))]; store.set('pop.projects', projects); listProjects();
  } catch { alert('That is not a POP backup file.'); }
};
const own = store.get('pop.own', {});
$('key').value = own.key || ''; $('model').value = own.model || 'anthropic/claude-sonnet-4.5';
$('save').onclick = () => { store.set('pop.own', { key: $('key').value.trim(), model: $('model').value.trim() }); $('saved').textContent = 'Saved in this browser.'; };
$('forget').onclick = () => { localStorage.removeItem('pop.own'); $('key').value = ''; $('saved').textContent = 'Removed.'; };
function view() {
  const v = ['plan', 'agent', 'projects', 'settings'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'plan';
  for (const name of ['plan', 'agent', 'projects', 'settings']) $(`v-${name}`).classList.toggle('hidden', name !== v);
  document.querySelectorAll('.tab[data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  if (v === 'projects') listProjects();
}
document.querySelectorAll('.tab[data-v]').forEach((b) => (b.onclick = () => (location.hash = b.dataset.v)));
addEventListener('hashchange', view);
load(); view();
