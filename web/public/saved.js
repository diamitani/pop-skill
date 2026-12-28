import { marked } from 'https://cdn.jsdelivr.net/npm/marked@12.0.2/+esm';
import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3.1.6/+esm';
import { zipSync, strToU8 } from 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/+esm';
import { docxBlob, pdfBlob } from './export.js';

const DOCS = { intent: 'Intent brief', master: 'Project master doc', jtbd: 'Jobs to be done', kpi: 'KPI framework', diagram: 'Architecture diagram', build: 'Build guide', handoff: 'Execution handoff', prd: 'PRD' };
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const call = async (url, method = 'GET', body) => {
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'That did not work. Try again.');
  return d;
};
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'project';
const save = (name, blob) => { const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
function button(label, fn, cls = 'btn alt small') {
  const b = el('button', cls, label); b.type = 'button';
  b.onclick = async () => { $('err').textContent = ''; b.disabled = true; try { await fn(b); } catch (e) { $('err').textContent = e.message; } b.disabled = false; };
  return b;
}
function downloads(row, load) {
  const files = async () => { const x = await load(); return [x.name, Object.keys(DOCS).filter((k) => x.docs[k]).map((k) => [DOCS[k], x.docs[k]])]; };
  row.append(
    button('Word', async () => { const [n, d] = await files(); save(`pop-${slug(n)}.docx`, await docxBlob(d)); }),
    button('PDF', async () => { const [n, d] = await files(); save(`pop-${slug(n)}.pdf`, await pdfBlob(d)); }),
    button('Zip', async () => { const [n, d] = await files(); save(`pop-${slug(n)}.zip`, new Blob([zipSync(Object.fromEntries(d.map(([t, v]) => [`${t.replaceAll(' ', '-')}.md`, strToU8(v)])))], { type: 'application/zip' })); }),
  );
}

async function shared(sid) {
  const x = await call(`/api/share/${sid}`);
  $('title').textContent = x.title; $('who').textContent = 'A plan shared from POP. Read only.';
  const row = el('div', 'row'); downloads(row, async () => ({ name: x.title, docs: x.docs })); $('view').append(row);
  for (const k of Object.keys(DOCS).filter((k) => x.docs[k])) {
    const card = el('details', 'card doc'); card.open = k === 'intent' || k === 'master'; card.style.marginTop = '12px';
    const body = el('div'); body.innerHTML = DOMPurify.sanitize(marked.parse(x.docs[k]), { FORBID_TAGS: ['img', 'style', 'form'] });
    card.append(el('summary', '', DOCS[k]), body); $('view').append(card);
    card.addEventListener('toggle', () => diagram(card)); if (card.open) diagram(card);
  }
}
async function diagram(card) {
  const code = card.open && card.querySelector('code.language-mermaid');
  if (!code) return;
  const mermaid = (await import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/+esm')).default;
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
  const { svg } = await mermaid.render(`s${Math.random().toString(36).slice(2)}`, code.textContent);
  const div = el('div', 'mermaid'); div.innerHTML = svg; code.parentElement.replaceWith(div);
}

function signInForm() {
  $('who').textContent = 'Enter your email and we send you a sign-in link. No password.';
  const form = el('form', 'card'), input = el('input'), note = el('p', 'mute');
  form.style.maxWidth = '420px'; input.type = 'email'; input.required = true; input.placeholder = 'you@company.com'; input.setAttribute('aria-label', 'Email');
  const send = el('button', 'btn', 'Email me the link'); send.style.marginTop = '12px';
  form.append(input, send, note);
  form.onsubmit = async (e) => { e.preventDefault(); note.textContent = 'Sending…'; try { await call('/api/auth/request', 'POST', { email: input.value }); note.textContent = 'Check your email and open the link.'; } catch (x) { note.textContent = x.message; } };
  $('view').replaceChildren(form);
}

async function mine() {
  const me = await call('/api/auth/me');
  if (!me.email) return signInForm();
  const { projects } = await call('/api/projects');
  $('who').replaceChildren(`Signed in as ${me.email}. `, button('Sign out', async () => { await call('/api/auth/logout', 'POST', {}); location.reload(); }, 'link'));
  $('view').replaceChildren();
  if (!projects.length) $('view').append(el('p', 'mute', 'Nothing saved yet. Draft a plan, then press "Save this project".'));
  for (const x of projects) {
    const card = el('div', 'card'); card.style.marginBottom = '12px';
    const row = el('div', 'row'), link = el('p', 'mute'); row.style.marginTop = '10px';
    const open = el('a', 'btn small', 'Reopen'); open.href = `/?open=${encodeURIComponent(x.id)}`;
    row.append(open);
    downloads(row, async () => ({ name: x.title, docs: (await call(`/api/projects/${x.id}`)).project.docs }));
    const show = (sid) => {
      link.replaceChildren();
      if (!sid) return;
      const a = el('a', '', `${location.origin}/projects?s=${sid}`); a.href = a.textContent;
      link.append('Anyone with this link can read the drafted files: ', a, ' ', button('Stop sharing', async () => { await call(`/api/projects/${x.id}/share`, 'DELETE'); show(null); }, 'link'));
    };
    row.append(
      button('Share link', async (b) => { const { share } = await call(`/api/projects/${x.id}/share`, 'POST', {}); show(share); await navigator.clipboard?.writeText(`${location.origin}/projects?s=${share}`).then(() => { b.textContent = 'Link copied'; }, () => {}); }),
      button('Delete', async () => { if (!confirm('Delete this saved project?')) return; await call(`/api/projects/${x.id}`, 'DELETE'); card.remove(); }),
    );
    show(x.share);
    card.append(el('h3', '', x.title), el('p', 'mute', `${x.files} files · saved ${new Date(x.at).toLocaleDateString()}`), row, link);
    $('view').append(card);
  }
}

// The token sits after the # so it never reaches server logs, and needs a click so mail scanners cannot use it up.
const signin = location.hash.match(/^#signin=([a-f0-9]{48})$/)?.[1];
const sid = new URLSearchParams(location.search).get('s');
const fail = (e) => { $('err').textContent = e.message; };
if (signin) {
  $('who').textContent = 'One more step.';
  $('view').append(button('Sign in', async () => { try { await call('/api/auth/verify', 'POST', { token: signin }); } finally { history.replaceState(null, '', '/projects'); $('view').replaceChildren(); await mine(); } }, 'btn'));
} else if (/^[a-f0-9]{48}$/.test(sid || '')) shared(sid).catch(fail);
else mine().catch(fail);
