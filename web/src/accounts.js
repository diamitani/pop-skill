// Email-link accounts and saved projects. No passwords. Everything lives in KV.
const DAY = 86400;
const token = () => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function hash(text) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const cookie = (value, age) => `pop_s=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
async function user(request, env) {
  const s = (request.headers.get('cookie') || '').match(/(?:^|;\s*)pop_s=([a-f0-9]{48})/)?.[1];
  return s ? env.POP_KV.get(`sess:${await hash(s)}`, 'json') : null;
}
async function count(env, key, max, ttl) {
  const n = Number(await env.POP_KV.get(key)) || 0;
  if (n >= max) return false;
  await env.POP_KV.put(key, String(n + 1), { expirationTtl: ttl });
  return true;
}

// Keep only the fields a project needs, within size limits.
export function cleanProject(x) {
  if (!x || typeof x.id !== 'string' || !/^[\w-]{1,64}$/.test(x.id)) return null;
  const str = (s, n) => String(s ?? '').slice(0, n);
  const docs = {};
  for (const [k, v] of Object.entries(x.docs || {})) if (/^[a-z]{2,12}$/.test(k)) docs[k] = str(v, 30000);
  const p = {
    id: x.id, ask: str(x.ask, 4000), docs, ready: Boolean(x.ready), at: Number(x.at) || Date.now(), answers: {},
    chat: (Array.isArray(x.chat) ? x.chat : []).slice(-60).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: str(m.content, 4000), names: (Array.isArray(m.names) ? m.names : []).slice(0, 6).map((n) => str(n, 120)) })),
    sources: (Array.isArray(x.sources) ? x.sources : []).slice(0, 6).map((s) => ({ name: str(s.name, 120), text: str(s.text, 6000) })),
  };
  return JSON.stringify(p).length > 400000 ? null : p;
}
const title = (p) => (p.ask || p.chat[0]?.content || 'Untitled').slice(0, 80);
// One index key per user: KV list() lags behind writes, so a fresh save would not show.
const index = async (env, uid) => (await env.POP_KV.get(`idx:${uid}`, 'json')) || [];
const setIndex = (env, uid, list) => env.POP_KV.put(`idx:${uid}`, JSON.stringify(list));
async function store(env, uid, p) {
  const list = await index(env, uid);
  const old = list.find((x) => x.id === p.id);
  if (!old && list.length >= 50) return false;
  await env.POP_KV.put(`proj:${uid}:${p.id}`, JSON.stringify(p));
  await setIndex(env, uid, [{ id: p.id, title: title(p), at: Date.now(), files: Object.keys(p.docs).length, share: old?.share || null }, ...list.filter((x) => x.id !== p.id)]);
  return true;
}

async function sendLink(env, email, link) {
  const subject = 'Your POP sign-in link';
  const text = `Open this link to sign in to POP and see your saved projects:\n\n${link}\n\nIt works once and expires in 30 minutes. If you didn't ask for it, ignore this email.`;
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: env.MAIL_FROM, to: [email], subject, text }) });
  if (!r.ok) console.log('mail failed', r.status, (await r.text()).slice(0, 300));
  return r.ok;
}

export async function accounts(request, env, pathname, json) {
  const method = request.method;
  // Writes must come from our own pages.
  const origin = request.headers.get('origin');
  if (method !== 'GET' && origin && origin !== new URL(request.url).origin) return json({ error: 'Not allowed.' }, 403);
  const body = method === 'GET' ? {} : await request.json().catch(() => ({}));

  if (pathname === '/api/auth/request' && method === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    if (email.length > 200 || !/^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/.test(email)) return json({ error: 'Enter a valid email.' }, 400);
    if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error: 'Email sign-in is not switched on yet.' }, 503);
    const d = new Date().toISOString().slice(0, 10);
    const ip = await hash(d + (request.headers.get('cf-connecting-ip') || ''));
    if (!(await count(env, `mail:ip:${ip}`, 8, DAY)) || !(await count(env, `mail:to:${await hash(email)}`, 4, 3600)) || !(await count(env, `mail:all:${d}`, 80, DAY))) return json({ error: 'Too many sign-in emails. Try again later.' }, 429);
    const t = token(), project = cleanProject(body.project);
    await env.POP_KV.put(`login:${await hash(t)}`, JSON.stringify({ email, project }), { expirationTtl: 1800 });
    const ok = await sendLink(env, email, `${new URL(request.url).origin}/projects#signin=${t}`);
    return ok ? json({ ok: true }) : json({ error: 'The email did not send. Try again in a minute.' }, 502);
  }
  if (pathname === '/api/auth/verify' && method === 'POST') {
    const key = `login:${await hash(String(body.token || ''))}`;
    const pending = await env.POP_KV.get(key, 'json');
    if (!pending) return json({ error: 'That link has expired or was already used. Ask for a new one.' }, 400);
    await env.POP_KV.delete(key);
    const uid = await hash(pending.email), s = token();
    await env.POP_KV.put(`sess:${await hash(s)}`, JSON.stringify({ uid, email: pending.email }), { expirationTtl: 30 * DAY });
    if (pending.project) await store(env, uid, pending.project);
    return json({ ok: true, email: pending.email, saved: pending.project?.id || null }, 200, { 'set-cookie': cookie(s, 30 * DAY) });
  }
  const share = pathname.match(/^\/api\/share\/([a-f0-9]{48})$/);
  if (share && method === 'GET') {
    const at = await env.POP_KV.get(`share:${share[1]}`, 'json');
    const p = at && (await env.POP_KV.get(`proj:${at.uid}:${at.id}`, 'json'));
    // Readers get the drafted files only, never the chat, uploads or email.
    return p ? json({ title: title(p), docs: p.docs }) : json({ error: 'This link is no longer shared.' }, 404);
  }

  const me = await user(request, env);
  if (pathname === '/api/auth/me') return json({ email: me?.email || null, mail: Boolean(env.RESEND_API_KEY && env.MAIL_FROM) });
  if (pathname === '/api/auth/logout' && method === 'POST') {
    const s = (request.headers.get('cookie') || '').match(/pop_s=([a-f0-9]{48})/)?.[1];
    if (s) await env.POP_KV.delete(`sess:${await hash(s)}`);
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  }
  if (!me) return json({ error: 'Sign in first.' }, 401);
  if (pathname === '/api/projects' && method === 'GET') return json({ email: me.email, projects: await index(env, me.uid) });
  if (pathname === '/api/projects' && method === 'PUT') {
    const p = cleanProject(body.project);
    if (!p) return json({ error: 'That project is too large to save.' }, 400);
    return (await store(env, me.uid, p)) ? json({ ok: true }) : json({ error: 'You have 50 saved projects. Delete one first.' }, 400);
  }
  const one = pathname.match(/^\/api\/projects\/([\w-]{1,64})(\/share)?$/);
  if (one) {
    const key = `proj:${me.uid}:${one[1]}`;
    const list = await index(env, me.uid);
    const meta = list.find((x) => x.id === one[1]);
    if (!meta) return json({ error: 'Project not found.' }, 404);
    if (!one[2] && method === 'GET') {
      const project = await env.POP_KV.get(key, 'json');
      return project ? json({ project }) : json({ error: 'Still saving. Try again in a minute.' }, 404);
    }
    if (!one[2] && method === 'DELETE') {
      if (meta.share) await env.POP_KV.delete(`share:${meta.share}`);
      await env.POP_KV.delete(key); await setIndex(env, me.uid, list.filter((x) => x !== meta)); return json({ ok: true });
    }
    if (one[2] && method === 'POST') {
      meta.share ||= token();
      await env.POP_KV.put(`share:${meta.share}`, JSON.stringify({ uid: me.uid, id: one[1] }));
      await setIndex(env, me.uid, list); return json({ share: meta.share });
    }
    if (one[2] && method === 'DELETE') {
      if (meta.share) await env.POP_KV.delete(`share:${meta.share}`);
      meta.share = null; await setIndex(env, me.uid, list); return json({ ok: true });
    }
  }
  return json({ error: 'Not found.' }, 404);
}
