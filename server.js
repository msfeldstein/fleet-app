// Fleet: zero-dependency Node server. Static files from ./public, JSON API and SSE under /api, agent pages under /site.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const store = require('./lib/store');
const runner = require('./lib/runner');
const mail = require('./lib/mail');
const push = require('./lib/push');
const routines = require('./lib/routines');
const { MODELS, modelOf } = require('./lib/models');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 30 * 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4a': 'audio/mp4', '.pdf': 'application/pdf', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2',
};
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const INLINE = /\.(png|jpe?g|gif|webp|mp4|webm|mov|mp3|m4a|txt|csv)$/i;
const SECRET = /\.(pem|key|p12|pfx|crt|cer|der|kdbx|env)$|(^|\/)(id_[a-z0-9]+|secrets?\.[a-z]+|credentials?\.[a-z]+|token[s]?\.[a-z]+)$/i;

// ---- views ----
function preview(a) {
  const m = a.messages.findLast((x) => !x.quiet && !x.routine);
  if (!m) return '';
  if (m.email) return `Email: ${m.email.subject || 'no subject'}`.slice(0, 160);
  if (m.role === 'user') return m.text ? 'You: ' + m.text.slice(0, 160) : 'You sent a photo';
  const text = m.parts.filter((p) => p.t === 'text' && p.text.trim()).pop();
  const ask = m.parts[m.parts.length - 1];
  if (!text && ask && ask.t === 'login') return `Needs your ${ask.site} login`;
  if (text) return text.text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]/g, '').trim().slice(0, 160);
  return m.error || (m.stopped ? 'Stopped' : '');
}
function summary(a) {
  const mcp = runner.mcpConfig(a);
  const seen = new Map(a.meta.mcp.map((s) => [s.name, s.status]));
  return {
    id: a.id, name: a.meta.name, look: a.meta.look || null, instructions: a.meta.instructions, model: modelOf(a).id, models: MODELS.map(({ id, name }) => ({ id, name })), activeAt: a.meta.activeAt, preview: preview(a),
    status: a.run ? (a.run.queued ? 'waiting' : 'working') : 'idle',
    unread: !a.run && a.meta.activeAt > a.meta.readAt,
    site: runner.siteVersion(a), refresh: runner.refreshInfo(a), routines: routines.info(a),
    connections: mcp.names.map((name) => ({ name, status: seen.get(name) || 'new' })), connectionProblem: mcp.problem || null,
  };
}

// ---- search: plain text across every thread (names are matched in the browser) ----
const plain = (t) => t.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').trim();
function messageText(m) {
  if (m.role === 'user') return [m.email && m.email.subject, m.text].filter(Boolean).join(' — ');
  return (m.parts || []).filter((p) => p.t === 'text' && p.text).map((p) => p.text).join(' ');
}
function search(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const a of store.agents.values()) {
    let n = 0;
    for (let i = a.messages.length - 1; i >= 0 && n < 3; i--) {
      const m = a.messages[i];
      if (m.quiet) continue;
      const text = plain(messageText(m)), low = text.toLowerCase();
      if (!text || !words.every((w) => low.includes(w))) continue;
      const at = low.indexOf(words[0]), from = Math.max(0, at - 40);
      const snippet = (from ? '…' : '') + text.slice(from, at + 120) + (at + 120 < text.length ? '…' : '');
      hits.push({ agent: a.id, message: m.id, at: m.at, role: m.role, snippet });
      n++;
    }
  }
  return hits.sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 60);
}

// ---- live events ----
const clients = new Set();
function emit(type, a, data) {
  if (!store.agents.has(a.id)) return;
  const payload = type === 'agent' ? summary(a) : { agent: a.id, ...(type === 'message' ? { message: data } : data) };
  const chunk = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(chunk);
}
function mailChanged() {
  const chunk = `event: mail\ndata: ${JSON.stringify(mail.view())}\n\n`;
  for (const res of clients) res.write(chunk);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();

// ---- the vault (its own container; it never gives a password back) ----
const BROWSER = process.env.BROWSER_URL || 'http://browser:3100';
async function vault(method, path, body, timeout = 20000) {
  let r, data;
  try {
    r = await fetch(BROWSER + path, { method, headers: { 'X-Fleet': '1' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    data = await r.json();
  } catch { throw fail(503, 'The vault is not responding. Try again in a moment.'); }
  if (!r.ok) throw fail(r.status, data.error || 'The vault hit a problem.');
  return data;
}

// ---- helpers ----
function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function fail(code, message) { return Object.assign(new Error(message), { code }); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n <= MAX_BODY) chunks.push(c); });
    req.on('end', () => {
      if (n > MAX_BODY) return reject(fail(413, 'That is too large to send.'));
      try { resolve(n ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(fail(400, 'Bad request')); }
    });
    req.on('error', reject);
  });
}
// Serves a file only if its real path (after symlinks) is inside root.
async function sendFile(req, res, root, rel, headers = {}) {
  let file, stat;
  try {
    root = await fs.promises.realpath(root);
    file = await fs.promises.realpath(path.join(root, rel));
    stat = await fs.promises.stat(file);
  } catch { throw fail(404, 'Not found'); }
  if (!file.startsWith(root + path.sep) || !stat.isFile()) throw fail(404, 'Not found');
  const h = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', ...headers };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || ''); // iOS needs ranges to play video
  let start = 0, end = stat.size - 1, code = 200;
  if (range && +range[1] < stat.size) {
    start = +range[1]; if (range[2]) end = Math.min(end, +range[2]);
    code = 206; h['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  h['Content-Length'] = Math.max(0, end - start + 1);
  res.writeHead(code, h);
  if (req.method === 'HEAD' || !stat.size) return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

function saveImages(a, images) {
  const dir = path.join(store.workspaceOf(a), 'uploads');
  return (Array.isArray(images) ? images : []).slice(0, 8).map((url) => {
    const m = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(url);
    if (!m) throw fail(400, 'That image could not be read.');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${store.newId()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
    fs.writeFileSync(path.join(dir, name), Buffer.from(m[2], 'base64'));
    return name;
  });
}

// Puts a message in an agent's thread and starts the agent, or leaves it for the end of its current turn.
function post(a, msg) {
  a.messages.push(msg);
  a.meta.pending.push(msg.id);
  if (!msg.routine && !msg.email) a.meta.activeAt = msg.at; // automatic: only a reply moves the agent up and marks it new
  if (!msg.email && !msg.routine) a.meta.readAt = msg.at;
  store.saveMessages(a); store.saveMeta(a);
  emit('message', a, msg);
  runner.kick(a);
  emit('agent', a);
  return msg;
}
function deliverEmail(a, m, dir) {
  const id = store.newId(), rel = path.join('uploads', `email-${m.id}`);
  if (m.files.length) fs.cpSync(dir, path.join(store.workspaceOf(a), rel), { recursive: true });
  post(a, { id, role: 'user', at: store.now(), text: m.text, email: { from: m.from, ...(m.auto ? { auto: true } : {}), subject: m.subject, at: m.at, files: m.files.map((n) => `${rel}/${n}`) } });
}

// Wakes an agent for one of its routines, unless the previous wake for it is still waiting its turn.
function wake(a, r, due) {
  if (a.messages.some((m) => m.routine && m.routine.id === r.id && a.meta.pending.includes(m.id))) return;
  post(a, { id: store.newId(), role: 'user', at: store.now(), text: r.prompt, routine: { id: r.id, title: r.title, ...(due ? { due } : {}) } });
}

async function api(req, res, url) {
  const { method } = req;
  // Agents have a shell, so other sites and the agents' own sandboxed pages must not be able to post here.
  // A custom header forces a CORS preflight, which this server never approves.
  if (method !== 'GET' && method !== 'HEAD' && req.headers['x-fleet'] !== '1') throw fail(403, 'Forbidden');
  const parts = url.pathname.split('/').slice(2).map(decodeURIComponent);

  if (parts[0] === 'health') return send(res, 200, { ok: true });
  if (parts[0] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('event: hello\ndata: {}\n\n');
    clients.add(res);
    return res.on('close', () => clients.delete(res));
  }
  if (parts[0] === 'push') {
    // presence: an open Fleet screen in use; while one is, replies don't notify.
    if (parts[1] === 'presence' && method === 'POST') { push.seen(); return send(res, 200, { ok: true }); }
    if (parts[1] === 'key' && method === 'GET') return send(res, 200, { key: push.publicKey });
    const b = method === 'GET' ? {} : await readBody(req);
    if (parts[1] === 'status' && method === 'POST') return send(res, 200, { on: push.has(String(b.endpoint || '')) });
    if (!parts[1] && method === 'POST') {
      push.subscribe(b.subscription, String(req.headers.origin || ''));
      const sent = await push.send({ title: 'Fleet', body: 'Notifications are on. You’ll get one when an agent replies and you’re not using Fleet.', url: '/' }, { force: true, endpoint: b.subscription.endpoint });
      return send(res, 201, { on: true, sent });
    }
    if (!parts[1] && method === 'DELETE') { push.unsubscribe(String(b.endpoint || '')); return send(res, 200, { on: false }); }
    throw fail(405, 'Method not allowed');
  }
  if (parts[0] === 'logins') {
    if (method === 'GET') return send(res, 200, await vault('GET', '/logins'));
    if (method === 'POST') {
      const b = await readBody(req);
      return send(res, 201, await vault('POST', '/logins', { site: b.site, username: b.username, password: b.password }));
    }
    if (method === 'DELETE' && /^[a-f0-9]+$/.test(parts[1] || '')) return send(res, 200, await vault('DELETE', `/logins/${parts[1]}`));
    throw fail(405, 'Method not allowed');
  }
  if (parts[0] === 'mail') {
    if (method === 'GET') { await mail.collect(); return send(res, 200, mail.view()); }
    if (method === 'POST') await vault('POST', '/mail', await readBody(req), 75000);
    else if (method === 'DELETE') await vault('DELETE', '/mail');
    else throw fail(405, 'Method not allowed');
    await mail.collect();
    return send(res, 200, mail.view());
  }
  if (parts[0] === 'search' && method === 'GET') return send(res, 200, search(String(url.searchParams.get('q') || '').slice(0, 200)));
  if (parts[0] !== 'agents') throw fail(404, 'Not found');
  if (parts.length === 1) {
    if (method === 'GET') return send(res, 200, [...store.agents.values()].map(summary));
    if (method === 'POST') return send(res, 201, summary(store.create()));
  }
  const a = store.agents.get(parts[1]);
  if (!a) throw fail(404, 'This agent no longer exists.');
  const action = parts[2];

  if (!action) {
    if (method === 'GET') return send(res, 200, { ...summary(a), messages: a.messages.slice(-300) });
    if (method === 'PATCH') {
      const b = await readBody(req);
      if (typeof b.name === 'string') a.meta.name = b.name.trim().slice(0, 40);
      if (b.look && typeof b.look === 'object') {
        const ok = (v, max) => Number.isInteger(v) && v >= 0 && v < max;
        if (ok(b.look.shape, 6) && ok(b.look.color, 8)) a.meta.look = { shape: b.look.shape, color: b.look.color };
      }
      if (typeof b.instructions === 'string') a.meta.instructions = b.instructions.trim().slice(0, 8000);
      if (b.model !== undefined) {
        if (!MODELS.some((m) => m.id === b.model)) throw fail(400, 'That model is not available.');
        a.meta.model = b.model;
      }
      store.saveMeta(a); emit('agent', a);
      return send(res, 200, summary(a));
    }
    if (method === 'DELETE') {
      await vault('DELETE', `/agents/${a.id}`); // closes its browser and deletes its profile (logins are shared, so they stay)
      runner.stop(a);
      store.remove(a);
      for (const c of clients) c.write(`event: gone\ndata: ${JSON.stringify({ id: a.id })}\n\n`);
      return send(res, 200, { ok: true });
    }
  }
  if (action === 'routines' && method === 'DELETE') {
    routines.remove(a, parts[3]); emit('agent', a);
    return send(res, 200, summary(a));
  }
  if (action === 'files' && method === 'GET') {
    // Any workspace file an agent links in chat, except hidden files (.env, .venv, ...) and key files.
    // Only pictures, video, audio and plain text show inline; everything else (HTML, SVG, ...) downloads,
    // and the sandbox CSP keeps any agent-made file from running as Fleet.
    const rel = parts.slice(3).join('/');
    const hidden = (r) => r.split(/[\\/]/).some((x) => !x || x.startsWith('.')) || SECRET.test(r);
    if (hidden(rel)) throw fail(404, 'Not found');
    try { // a symlink must not lead to a hidden file either
      const root = await fs.promises.realpath(store.workspaceOf(a));
      if (hidden(path.relative(root, await fs.promises.realpath(path.join(root, rel))))) throw 0;
    } catch { throw fail(404, 'Not found'); }
    const name = path.basename(rel).replace(/["\\\r\n]/g, '_');
    const show = INLINE.test(rel) && !url.searchParams.has('download');
    return sendFile(req, res, store.workspaceOf(a), rel, {
      'Content-Security-Policy': 'sandbox; default-src \'none\'; img-src \'self\'; media-src \'self\'',
      'Content-Disposition': `${show ? 'inline' : 'attachment'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(path.basename(rel))}`,
    });
  }
  if (method !== 'POST') throw fail(405, 'Method not allowed');
  if (action === 'messages') {
    const b = await readBody(req);
    const text = String(b.text || '').trim();
    const images = saveImages(a, b.images);
    if (!text && !images.length) throw fail(400, 'Write a message first.');
    if (!store.agents.has(a.id)) throw fail(404, 'This agent no longer exists.');
    return send(res, 201, post(a, { id: store.newId(), role: 'user', at: store.now(), text, ...(images.length ? { images } : {}) }));
  }
  if (action === 'stop') { runner.stop(a); return send(res, 200, { ok: true }); }
  if (action === 'read') {
    a.meta.readAt = store.now(); store.saveMeta(a); emit('agent', a);
    return send(res, 200, { ok: true });
  }
  throw fail(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(405, 'Method not allowed');
    const site = /^\/site\/([a-f0-9]+)(\/.*)?$/.exec(url.pathname);
    if (site) {
      const a = store.agents.get(site[1]);
      if (!a) throw fail(404, 'Not found');
      if (!site[2]) { res.writeHead(302, { Location: `/site/${a.id}/` }); return res.end(); }
      let rel = decodeURIComponent(site[2]);
      if (rel.endsWith('/')) rel += 'index.html';
      // The page is agent-made, so it gets an opaque origin (no access to Fleet); "*" lets it fetch its own files.
      return await sendFile(req, res, path.join(store.workspaceOf(a), 'site'), rel,
        { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals', 'Access-Control-Allow-Origin': '*' });
    }
    const embed = /^\/embed\/([a-f0-9]+)\/(.+)$/.exec(url.pathname);
    if (embed) {
      // Small HTML pages an agent embeds in its chat (and the files they load), from anywhere in its workspace.
      // Same sandbox as the agent page; hidden and key-like paths stay out of reach.
      const a = store.agents.get(embed[1]);
      if (!a) throw fail(404, 'Not found');
      const rel = decodeURIComponent(embed[2]);
      const hidden = (r) => r.split(/[\\/]/).some((x) => !x || x.startsWith('.')) || SECRET.test(r);
      let file;
      try {
        const root = await fs.promises.realpath(store.workspaceOf(a));
        file = await fs.promises.realpath(path.join(root, rel));
        if (hidden(rel) || hidden(path.relative(root, file)) || !file.startsWith(root + path.sep)) throw 0;
      } catch { throw fail(404, 'Not found'); }
      const headers = { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals', 'Access-Control-Allow-Origin': '*' };
      if (!/\.html?$/i.test(file)) return await sendFile(req, res, store.workspaceOf(a), rel, headers);
      let html;
      try { html = await fs.promises.readFile(file, 'utf8'); } catch { throw fail(404, 'Not found'); }
      // Helper for the page: tells the chat how tall the content is (so the frame fits it without a scrollbar),
      // and window.fleet.send(text) posts a message to the chat as the user. Goes right after the doctype (quirks mode otherwise).
      const helper = `<script>(()=>{let last=0;const tell=()=>{const b=document.body;if(!b)return;const r=b.getBoundingClientRect(),s=getComputedStyle(b);`
        + `const h=Math.ceil(Math.max(b.scrollHeight,r.bottom+parseFloat(s.marginBottom)+scrollY));if(h!==last){last=h;parent.postMessage({fleetEmbedHeight:h},'*');}};`
        + `new ResizeObserver(tell).observe(document.documentElement);addEventListener('DOMContentLoaded',()=>{new ResizeObserver(tell).observe(document.body);tell();});addEventListener('load',tell);`
        + `window.fleet={send:(text)=>{text=String(text==null?'':text).trim();if(text)parent.postMessage({fleetSend:text},'*');}};})();</script>`;
      html = html.replace(/^(\uFEFF?\s*<!doctype[^>]*>)?/i, (d) => (d || '') + helper);
      const body = Buffer.from(html);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Length': body.length, ...headers });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    await sendFile(req, res, PUBLIC, rel);
  } catch (e) {
    if (!e.code || typeof e.code !== 'number') console.error(e);
    if (res.headersSent) return res.destroy();
    send(res, typeof e.code === 'number' ? e.code : e instanceof URIError ? 400 : 500, { error: typeof e.code === 'number' ? e.message : 'Something went wrong.' });
  }
});

store.load();
runner.init(emit);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`fleet listening on ${PORT}`);
  for (const a of store.agents.values()) runner.kick(a);
  routines.init(wake);
  mail.init({ vault, deliver: deliverEmail, changed: mailChanged });
});
process.on('SIGTERM', () => {
  runner.shutdown();
  for (const c of clients) c.end();
  server.close();
  setTimeout(() => process.exit(0), 2500);
});
