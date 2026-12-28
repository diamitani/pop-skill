import { marked } from 'https://cdn.jsdelivr.net/npm/marked@12.0.2/+esm';
import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3.1.6/+esm';
import { zipSync, strToU8 } from 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/+esm';

const $ = (id) => document.getElementById(id);
const DOCS = { intent: 'Intent brief', master: 'Project master doc', jtbd: 'Jobs to be done', kpi: 'KPI framework', diagram: 'Architecture diagram', build: 'Build guide', handoff: 'Execution handoff', prd: 'PRD' };
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { $('err').textContent = 'Browser storage is full. Export a backup.'; } },
};
const fresh = () => ({ id: crypto.randomUUID(), ask: '', answers: {}, docs: {}, chat: [], sources: [], ready: false, at: Date.now() });
let projects = store.get('pop.projects', []);
let p = projects.find((x) => x.id === store.get('pop.current', null)) || fresh();
p.sources ||= [];
let me = null, mail = false, savedAt = '';
let ctrl = null, busy = false, mermaidLib, pending = [], reading = 0;

function save() {
  p.at = Date.now();
  projects = [p, ...projects.filter((x) => x.id !== p.id)].filter((x) => x.ask || x.chat.length || Object.keys(x.docs).length);
  store.set('pop.projects', projects); store.set('pop.current', p.id);
  list();
}

// ---- model calls (free hosted model, or the visitor's own OpenRouter key) ----
async function stream(body, onText, signal, retry = 0) {
  const own = store.get('pop.own', null);
  const url = own?.provider === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
  const post = (b) => fetch('/api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), signal });
  let res;
  if (own?.key) {
    const m = await (await post({ ...body, messagesOnly: true })).json();
    if (m.error) throw new Error(m.error);
    res = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${own.key}` }, body: JSON.stringify({ model: own.model, messages: m.messages, stream: true, max_tokens: 5000 }) }).catch(() => { throw new Error('Could not reach your provider. Check your connection and key.'); });
  } else res = await post(body);
  if (!res.ok) { let e = await res.json().catch(() => ({})); e = Array.isArray(e) ? e[0] || {} : e; const why = e.error?.message || e.error || `Request failed (${res.status})`; if (own?.key) throw new Error(`Your provider said: ${why}`); if (res.status === 429 || res.status === 503) $('settings').showModal(); throw new Error(why); }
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
  if (!text.trim()) { if (retry < 2) return stream(body, onText, signal, retry + 1); throw new Error('The model returned nothing. Try again.'); }
  if (finish === 'length') { text += '\n\n_This document hit the length limit. Press "Rewrite this one" or use your own key for longer output._'; onText(text); }
  return text;
}

const html = (md) => DOMPurify.sanitize(marked.parse(md), { FORBID_TAGS: ['img', 'style', 'form'] });
const clean = (s) => s.replace(/\[(DRAFT|READY)[^\]\n]*\]?/g, '').trim();
const CORE = ['intent', 'master', 'jtbd', 'kpi', 'diagram', 'build', 'handoff'];
// Which files this reply asks for, with a fallback when the model forgets its tag.
function toDraft(job, reply) {
  const tag = reply.match(/\[DRAFT:([a-z, ]+)\]/i)?.[1].toLowerCase().split(/[, ]+/).filter(Boolean) || [];
  if (tag.includes('all')) return CORE.filter((k) => k !== 'intent' || !job.docs.intent);
  const keys = tag.filter((k) => DOCS[k]);
  const turns = job.chat.filter((m) => m.role === 'user').length;
  if (turns >= 7 && !job.docs.master) return CORE.filter((k) => !job.docs[k]);
  if (turns >= 2 && !job.docs.intent && !keys.includes('intent')) keys.unshift('intent');
  return keys;
}
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
async function diagrams(root) {
  for (const code of root.querySelectorAll('code.language-mermaid')) {
    try {
      mermaidLib ||= (await import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/+esm')).default;
      mermaidLib.initialize({ startOnLoad: false, securityLevel: 'strict' });
      const { svg } = await mermaidLib.render(`m${Math.random().toString(36).slice(2)}`, code.textContent);
      const div = el('div', 'mermaid'); div.innerHTML = svg; code.parentElement.replaceWith(div);
    } catch { code.parentElement.insertAdjacentHTML('afterend', '<p class="mute">This diagram has a syntax error. Press Rewrite.</p>'); }
    document.querySelectorAll('body > [id^="dm"]').forEach((n) => n.remove());
  }
}
const download = (name, data, type) => { const a = el('a'); a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
const slug = () => (p.ask.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'project');
async function save_as(type, docs, name, button) {
  const label = button.textContent; button.disabled = true; button.textContent = 'Preparing…'; $('err').textContent = '';
  try {
    const make = await import('./export.js');
    download(`${name}.${type}`, await (type === 'pdf' ? make.pdfBlob(docs) : make.docxBlob(docs)));
  } catch (e) { $('err').textContent = `Could not make the ${type === 'pdf' ? 'PDF' : 'Word file'}: ${e.message}`; }
  finally { button.disabled = false; button.textContent = label; }
}
const snapshot = () => JSON.stringify([p.id, p.ask, p.docs, p.chat.length]);
const drafted = () => Object.keys(p.docs).some((k) => k !== 'intent');
const saveLabel = () => { $('keep').textContent = me ? (savedAt === snapshot() ? 'Saved ✓' : 'Save this project') : 'Save this project'; };
// Signed-in users have drafted projects saved to their account.
async function cloudSave() {
  if (!me || busy || !drafted() || savedAt === snapshot()) return;
  const mark = snapshot();
  const r = await fetch('/api/projects', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: p }) }).catch(() => null);
  if (r?.ok) savedAt = mark; else if (r?.status === 401) me = null; else $('err').textContent = (await r?.json().catch(() => null))?.error || 'Could not save to your account.';
  saveLabel();
}
const scroll = (n) => n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

function bubble(role, text, names = []) {
  const d = el('div', `msg ${role}`);
  if (role === 'user') { d.textContent = text; for (const n of names) d.append(el('span', 'att', n)); }
  else d.innerHTML = html(clean(text));
  $('log').append(d); return d;
}
function card(k, open) {
  const box = el('details', 'card doc'); box.dataset.k = k; box.open = open;
  box.append(el('summary', '', DOCS[k]));
  const body = el('div'), row = el('div', 'row'), editor = el('textarea', 'hidden'); editor.rows = 18;
  const btn = (label, fn) => { const b = el('button', 'btn alt small', label); b.onclick = fn; row.append(b); return b; };
  const paint = async (final) => { body.innerHTML = html(p.docs[k] || ''); if (final) await diagrams(body); };
  const edit = btn('Edit', () => {
    if (busy) return;
    if (editor.classList.contains('hidden')) { editor.value = p.docs[k]; editor.classList.remove('hidden'); body.classList.add('hidden'); edit.textContent = 'Save'; }
    else { p.docs[k] = editor.value; save(); editor.classList.add('hidden'); body.classList.remove('hidden'); edit.textContent = 'Edit'; paint(true); }
  });
  btn('Rewrite', () => !busy && write([k]));
  btn('Copy', async (e) => { await navigator.clipboard.writeText(p.docs[k]); e.target.textContent = 'Copied'; });
  btn('Word', (e) => !busy && save_as('docx', [[DOCS[k], p.docs[k]]], `${slug()}-${k}`, e.target));
  btn('PDF', (e) => !busy && save_as('pdf', [[DOCS[k], p.docs[k]]], `${slug()}-${k}`, e.target));
  btn('Markdown', () => download(`${slug()}-${k}.md`, p.docs[k], 'text/markdown'));
  box.append(body, editor, row); box.paint = paint;
  return box;
}

function state() {
  const talking = p.chat.length > 0 || Object.keys(p.docs).length > 0;
  document.body.classList.toggle('talking', talking);
  $('actions').classList.toggle('hidden', !talking);
  for (const id of ['zip', 'allword', 'allpdf']) $(id).classList.toggle('hidden', !Object.keys(p.docs).length);
  $('keep').classList.toggle('hidden', !drafted() || busy || !(me || mail)); saveLabel();
  if (me && !busy) cloudSave();
  $('stop').classList.toggle('hidden', !(busy && ctrl));
  $('write').disabled = $('send').disabled = busy;
  $('write').classList.toggle('alt', !p.ready);
  $('write').textContent = busy && ctrl ? 'Writing…' : Object.keys(p.docs).length ? 'Rewrite package' : 'Draft everything now';
}
function load() {
  $('log').replaceChildren(); $('err').textContent = ''; pending = []; chips();
  p.chat.forEach((m) => bubble(m.role, m.content, m.names));
  Object.keys(DOCS).filter((k) => k in p.docs).forEach((k, i) => { const c = card(k, i === 0); $('log').append(c); c.paint(true); });
  state(); list();
}

// ---- links and files ----
function chips() {
  $('chips').replaceChildren(...pending.map((s, i) => { const b = el('button', 'tab', `${s.name.slice(0, 40)} ×`); b.type = 'button'; b.onclick = () => { pending.splice(i, 1); chips(); }; return b; }));
}
async function readShared(label, request) {
  reading++; $('status').textContent = `Reading ${label}…`;
  try {
    const res = await request(); const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `I could not read ${label}.`);
    return d;
  } finally { if (!--reading) $('status').textContent = ''; }
}
async function attach(files) {
  $('err').textContent = '';
  for (const f of [...files].slice(0, 5)) {
    const job = p;
    try {
      let d;
      if (/\.(txt|md|csv|json)$/i.test(f.name)) d = { name: f.name, text: (await f.text()).slice(0, 6000) };
      else {
        if (f.size > 4e6) throw new Error(`${f.name} is over 4 MB.`);
        const form = new FormData(); form.append('file', f);
        d = await readShared(f.name, () => fetch('/api/file', { method: 'POST', body: form }));
      }
      if (job === p) { pending.push(d); chips(); }
    } catch (e) { $('err').textContent = e.message; }
  }
}
$('file').onchange = (e) => { attach(e.target.files); e.target.value = ''; };
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) attach(e.dataTransfer.files); });
$('say').addEventListener('paste', (e) => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } });

// ---- the conversation ----
async function send(text) {
  if (busy || reading) return;
  if (!text && !pending.length) return;
  text ||= 'Here is what I have. Take a look.';
  busy = true; ctrl = null; $('err').textContent = ''; state();
  const job = p, sources = job.sources.length;
  let u, d, next = [];
  try {
    const shared = pending; pending = []; chips();
    for (const url of (text.match(/https?:\/\/[^\s<>"']+/g) || []).slice(0, 3)) {
      try { shared.push(await readShared(url, () => fetch('/api/link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: url.replace(/[).,]+$/, '') }) }))); }
      catch (e) { $('err').textContent = e.message; }
    }
    if (job !== p) return;
    job.sources = [...shared, ...job.sources].slice(0, 6);
    const names = shared.map((s) => s.name);
    job.chat.push({ role: 'user', content: text, names }); job.ask ||= text;
    $('say').value = ''; u = bubble('user', text, names); d = bubble('assistant', '…'); state(); scroll(d);
    const reply = await stream({ kind: 'chat', messages: job.chat, sources: job.sources, drafted: Object.keys(job.docs) }, (t) => { d.innerHTML = html(clean(t)); scroll(d); });
    job.chat.push({ role: 'assistant', content: clean(reply) || 'Drafting your files now.' });
    d.innerHTML = html(job.chat.at(-1).content);
    next = toDraft(job, reply);
    job.ready = job.ready || next.includes('master'); save();
  } catch (e) {
    if (job.chat.at(-1)?.role === 'user') job.chat.pop();
    job.sources = job.sources.slice(job.sources.length - sources);
    u?.remove(); d?.remove(); $('say').value = text; $('err').textContent = e.message;
  } finally { busy = false; state(); }
  if (next.length && job === p) await write(next);
}
$('composer').onsubmit = (e) => { e.preventDefault(); send($('say').value.trim()); };
$('say').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); send($('say').value.trim()); } };
for (const b of $('ideas').querySelectorAll('button')) b.onclick = () => send(b.textContent);

async function write(keys) {
  if (busy) return;
  busy = true; ctrl = new AbortController(); $('err').textContent = ''; state();
  const job = p;
  const transcript = job.chat.map((m) => `${m.role === 'user' ? 'Me' : 'POP'}: ${m.content}`).join('\n').slice(-8000);
  try {
    for (const k of keys) {
      if (job !== p) break;
      const before = job.docs[k];
      let c = $('log').querySelector(`[data-k="${k}"]`);
      if (!c) { c = card(k, true); $('log').append(c); }
      c.open = keys.length === 1 || k === keys[0]; job.docs[k] = '_Writing…_'; c.paint(); scroll(c);
      let last = 0;
      try {
        job.docs[k] = await stream({ artifact: k, ask: job.ask, answers: job.answers, transcript, sources: job.sources }, (t) => { job.docs[k] = t; if (Date.now() - last > 150) { last = Date.now(); c.paint(); } }, ctrl.signal);
      } catch (e) { if (before) { job.docs[k] = before; c.paint(true); } else { delete job.docs[k]; c.remove(); } throw e; }
      if (job === p) { save(); await c.paint(true); state(); }
    }
  } catch (e) { $('err').textContent = e.name === 'AbortError' ? 'Stopped.' : e.message; }
  finally { busy = false; ctrl = null; state(); }
}
$('picks').innerHTML = Object.entries(DOCS).map(([k, v]) => `<label class="check"><input type="checkbox" value="${k}" ${k === 'prd' ? '' : 'checked'}>${v}</label>`).join('');
$('write').onclick = () => { const keys = [...$('picks').querySelectorAll('input:checked')].map((c) => c.value); $('pickbox').open = false; if (keys.length && p.ask) write(keys); };
$('stop').onclick = () => ctrl?.abort();
$('zip').onclick = () => {
  const files = Object.fromEntries(Object.entries(p.docs).map(([k, v]) => [`${DOCS[k].replaceAll(' ', '-')}.md`, strToU8(v)]));
  download(`pop-${slug()}.zip`, zipSync(files), 'application/zip');
};

for (const [id, type] of [['allword', 'docx'], ['allpdf', 'pdf']]) $(id).onclick = (e) => !busy && save_as(type, Object.keys(DOCS).filter((k) => p.docs[k]).map((k) => [DOCS[k], p.docs[k]]), `pop-${slug()}`, e.target);

$('keep').onclick = () => { if (me) return void cloudSave(); $('savemsg').textContent = ''; $('savebox').showModal(); };
$('saveclose').onclick = () => $('savebox').close();
$('saveform').onsubmit = async (e) => {
  e.preventDefault(); $('savemsg').textContent = 'Sending…'; $('savesend').disabled = true;
  const r = await fetch('/api/auth/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: $('saveemail').value, project: p }) }).catch(() => null);
  const d = await r?.json().catch(() => null);
  $('savemsg').textContent = r?.ok ? 'Check your email and open the link to finish saving. It can take a minute.' : d?.error || 'That did not work. Try again.';
  $('savesend').disabled = false;
};
// Open a saved project from the "Your projects" page.
async function openSaved(id) {
  const r = await fetch(`/api/projects/${encodeURIComponent(id)}`).catch(() => null);
  if (!r?.ok) { $('err').textContent = 'Could not open that project. Sign in again from Your projects.'; return; }
  const x = (await r.json()).project;
  p = x; projects = [x, ...projects.filter((y) => y.id !== x.id)]; store.set('pop.projects', projects); store.set('pop.current', x.id); load(); savedAt = snapshot(); saveLabel();
}
fetch('/api/auth/me').then((r) => r.json()).then(async (d) => {
  me = d.email; mail = d.mail;
  const id = new URLSearchParams(location.search).get('open');
  if (id) { history.replaceState(null, '', '/'); await openSaved(id); } else state();
}).catch(() => {});

// ---- projects and settings ----
function list() {
  $('list').replaceChildren(...projects.map((x) => {
    const row = el('div', `proj${x.id === p.id ? ' on' : ''}`);
    const open = el('button', 'link', x.ask.slice(0, 42) || x.chat[0]?.content.slice(0, 42) || 'Untitled');
    open.onclick = () => { if (busy) return; p = x; p.sources ||= []; store.set('pop.current', p.id); document.body.classList.remove('menu'); load(); };
    const del = el('button', 'link', '×'); del.title = 'Delete';
    del.onclick = () => { if (busy || !confirm('Delete this project?')) return; projects = projects.filter((y) => y.id !== x.id); store.set('pop.projects', projects); if (p.id === x.id) p = fresh(); load(); };
    row.append(open, del); return row;
  }));
}
$('new').onclick = () => { if (busy) return; p = fresh(); store.set('pop.current', p.id); $('say').value = ''; document.body.classList.remove('menu'); load(); };
$('menu').onclick = () => document.body.classList.toggle('menu');
$('export').onclick = () => download('pop-backup.json', JSON.stringify(projects), 'application/json');
$('import').onchange = async (e) => {
  try {
    const data = JSON.parse(await e.target.files[0].text());
    const ok = data.filter((x) => typeof x.id === 'string' && typeof x.ask === 'string' && x.docs && Array.isArray(x.chat));
    projects = [...ok, ...projects.filter((x) => !ok.some((y) => y.id === x.id))]; store.set('pop.projects', projects); list();
  } catch { alert('That is not a POP backup file.'); }
};
const own = store.get('pop.own', {});
const MODELS = { gemini: 'gemini-helium', openrouter: 'openrouter/free' };
$('provider').value = own.provider || (own.key ? 'openrouter' : 'gemini'); $('key').value = own.key || ''; $('model').value = own.model || MODELS[$('provider').value];
$('provider').onchange = () => { $('model').value = MODELS[$('provider').value]; };
const keyState = () => { $('openset').textContent = store.get('pop.own', {}).key ? 'Using your key ✓' : 'Add your free API key'; };
keyState();
for (const b of document.querySelectorAll('[data-key]')) b.onclick = () => $('settings').showModal();
$('openset').onclick = () => $('settings').showModal();
$('closeset').onclick = () => $('settings').close();
$('save').onclick = () => { store.set('pop.own', { provider: $('provider').value, key: $('key').value.trim(), model: $('model').value.trim() || MODELS[$('provider').value] }); keyState(); $('settings').close(); };
$('forget').onclick = () => { localStorage.removeItem('pop.own'); $('key').value = ''; keyState(); };
load();
