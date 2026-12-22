// The vault (saved logins) and the browser agents use. Passwords come in through POST /logins and only ever go out
// into a password field on a matching website: no endpoint or tool returns them, and tool output is scrubbed of them.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { chromium } = require('playwright-core');

const VAULT = process.env.VAULT_DIR || '/vault';
const FILE = path.join(VAULT, 'logins.json');
const PROFILES = path.join(VAULT, 'profiles');
const PORT = Number(process.env.PORT || 3100);
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const IDLE_MS = 15 * 60 * 1000;
const MAX_BROWSERS = 3;
fs.mkdirSync(PROFILES, { recursive: true, mode: 0o700 });

const fail = (code, message) => Object.assign(new Error(message), { code, plain: true });
const mail = require('./mail')(VAULT, fail);

// ---- logins ----
let logins = [];
if (fs.existsSync(FILE)) logins = JSON.parse(fs.readFileSync(FILE, 'utf8')); // a damaged file must stop us, not be overwritten
function save(next) {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
  logins = next;
}
const isPrivate = (h) => !h.includes('.') || /\.(local|lan|home|internal)$/.test(h)
  || (net.isIPv4(h) && /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h));
function parseSites(text) {
  const sites = String(text || '').split(/[\s,]+/).filter(Boolean).map((s) => {
    let u; try { u = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s); } catch { throw fail(400, `“${s}” is not a website address.`); }
    if (!/^https?:$/.test(u.protocol) || !u.hostname) throw fail(400, `“${s}” is not a website address.`);
    const host = u.hostname.replace(/^www\./, '');
    const port = (/^(?:[a-z]+:\/\/)?[^/]*:(\d+)(?:\/|$)/i.exec(s) || [])[1] || '';
    return { host, port, http: u.protocol === 'http:' || isPrivate(host) };
  });
  if (!sites.length) throw fail(400, 'Enter the website this login is for.');
  return sites.slice(0, 10);
}
const siteText = (s) => s.host + (s.port ? ':' + s.port : '');
function siteMatches(login, address) {
  let u; try { u = new URL(address); } catch { return false; }
  return login.sites.some((s) => {
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && s.http)) return false;
    if (s.port && s.port !== (u.port || (u.protocol === 'https:' ? '443' : '80'))) return false;
    // Subdomains count, except for IP addresses and bare names.
    return u.hostname === s.host || (s.host.includes('.') && !net.isIP(s.host) && u.hostname.endsWith('.' + s.host));
  });
}
// Every login is for all agents (older ones may still carry an `agent` field; it is ignored).
const publicLogin = (l) => ({ id: l.id, sites: l.sites.map(siteText), username: l.username });
function addLogin(b) {
  const sites = parseSites(b.site);
  const username = String(b.username || '').trim().slice(0, 300), password = String(b.password || '');
  if (password.length < 4) throw fail(400, password ? 'That password is too short to keep hidden reliably.' : 'Enter the password.');
  if (password.length > 1000) throw fail(400, 'That password is too long.');
  const login = { id: crypto.randomBytes(4).toString('hex'), sites, username, password };
  // Same site and account: this is a new password for it.
  const same = (l) => l.username === username && l.sites.map(siteText).join() === sites.map(siteText).join();
  save([...logins.filter((l) => !same(l)), login]);
  return publicLogin(login);
}

function scrub(text) {
  let out = String(text);
  const forms = new Set();
  for (const { password: p } of logins) {
    const json = JSON.stringify(p).slice(1, -1);
    const html = p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    for (const f of [p, p.trim(), p.replace(/\s+/g, ' ').trim(), json, html, p.replace(/'/g, "''"), encodeURIComponent(p), encodeURIComponent(p).replace(/%20/g, '+'), new URLSearchParams({ p }).toString().slice(2), Buffer.from(p).toString('base64')]) if (f.length >= 4) forms.add(f);
  }
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join('[hidden password]');
  return out;
}
const hasSecret = (text) => scrub(text) !== String(text);

// ---- one browser per agent, with its own profile, so sign-ins last ----
const browsers = new Map(); // agent id -> { context, page, busy, used }
async function browserFor(id) {
  const open = browsers.get(id);
  if (open) return open;
  while (browsers.size >= MAX_BROWSERS) {
    const idle = [...browsers].filter(([, b]) => !b.busy).sort((x, y) => x[1].used - y[1].used)[0];
    if (!idle) throw fail(503, 'All browsers are in use. Try again in a minute.');
    await closeBrowser(idle[0]);
  }
  const b = { context: null, page: null, busy: true, used: Date.now() };
  browsers.set(id, b);
  try {
    const dir = path.join(PROFILES, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Left behind when the container is replaced; Chromium would refuse the profile.
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.rmSync(path.join(dir, f), { force: true });
    b.context = await chromium.launchPersistentContext(dir, {
      executablePath: CHROMIUM, headless: true, chromiumSandbox: true, acceptDownloads: false,
      viewport: { width: 1280, height: 900 }, timeout: 60000,
    });
  } catch (e) { browsers.delete(id); throw e; }
  b.context.setDefaultTimeout(10000);
  b.context.setDefaultNavigationTimeout(45000);
  const track = (p) => {
    b.page = p;
    p.on('close', () => { if (b.page === p) b.page = b.context.pages().filter((x) => x !== p).pop() || null; });
  };
  b.context.pages().forEach(track);
  b.context.on('page', track);
  b.context.on('close', () => { if (browsers.get(id) === b) browsers.delete(id); });
  return b;
}
async function closeBrowser(id) {
  const b = browsers.get(id);
  browsers.delete(id);
  if (b && b.context) await b.context.close().catch(() => {});
}
setInterval(() => { for (const [id, b] of browsers) if (!b.busy && Date.now() - b.used > IDLE_MS) closeBrowser(id); }, 60000).unref();

async function settle(page) {
  await page.waitForTimeout(400).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
}
async function describePage(b, max = 15000) {
  const { page } = b;
  if (!page) return 'No page is open. Use browser_open.';
  // The snapshot includes what is typed in fields, passwords too, so it must go through scrub().
  const tree = scrub(await page.ariaSnapshot({ mode: 'ai', timeout: 15000 }));
  const tabs = b.context.pages().length;
  return `Page: ${await page.title().catch(() => '')}\nURL: ${page.url()}${tabs > 1 ? `\nOpen tabs: ${tabs} (browser_tabs lists them)` : ''}\n\n${tree.slice(0, max)}${tree.length > max ? `\n[cut at ${max} of ${tree.length} characters; browser_read shows more]` : ''}`;
}
async function screenshot(b, full) {
  const { page } = b;
  for (const frame of page.frames()) {
    const seen = await frame.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    if (hasSecret(seen)) throw fail(400, 'No screenshot: this page is showing a saved password as text.');
    for (const h of await frame.$$('input, textarea').catch(() => [])) {
      const { value, type } = await h.evaluate((el) => ({ value: el.value, type: el.type })).catch(() => ({ value: '' }));
      const hide = type === 'password' || hasSecret(value || '');
      await h.evaluate((el, on) => el.toggleAttribute('data-fleet-hide', on), hide).catch(() => {});
    }
  }
  return page.screenshot({ type: 'jpeg', quality: 70, fullPage: !!full, mask: page.frames().map((f) => f.locator('[data-fleet-hide]')), maskColor: '#777777' });
}
async function fillLogin(b, agent, { login: id, username_ref, password_ref, submit }) {
  const login = visible(agent).find((l) => l.id === id);
  if (!login) throw fail(404, 'No such login. Use list_logins.');
  if (!username_ref && !password_ref) throw fail(400, 'Give username_ref, password_ref or both.');
  // Element handles are tied to the document they came from, so a navigation after the check cannot redirect the password.
  const target = async (ref) => {
    const el = await b.page.getByRef(ref).elementHandle();
    const frame = await el.ownerFrame();
    const at = frame ? frame.url() : '';
    if (!siteMatches(login, at)) throw fail(403, `Refused: this login is for ${login.sites.map(siteText).join(', ')}, but that field is on ${at.split(/[?#]/)[0] || 'an unknown page'}. If that really is the right sign-in page, ask the user to save the login with that address too (request_login).`);
    return el;
  };
  const user = username_ref && await target(username_ref);
  const pass = password_ref && await target(password_ref);
  if (pass && !(await pass.evaluate((el) => el.tagName === 'INPUT' && el.type === 'password'))) throw fail(400, 'Refused: password_ref is not a password field. Passwords only go into password fields.');
  if (user) await user.fill(login.username);
  if (pass) await pass.fill(login.password);
  if (submit) { await (pass || user).press('Enter'); await settle(b.page); }
  return `Filled in ${[user && 'the username', pass && 'the password'].filter(Boolean).join(' and ')}${submit ? ' and pressed Enter' : ''}.`;
}
const visible = () => logins;

// ---- "I am human" check boxes, clicked here so agents don't spend turns on them. Only the box: picture puzzles are left to the agent. ----
const CHECKS = [
  { name: 'reCAPTCHA', url: /\/recaptcha\/(api2|enterprise)\/anchor/, box: '#recaptcha-anchor[aria-checked="false"]', done: '#recaptcha-anchor[aria-checked="true"]' },
  { name: 'hCaptcha', url: /hcaptcha\.com\/.*frame=checkbox/, box: '#checkbox[aria-checked="false"]', done: '#checkbox[aria-checked="true"]' },
  { name: 'Cloudflare', url: /^https:\/\/challenges\.cloudflare\.com\// },
];
const tried = new WeakSet(); // frames already clicked once
const turnstileDone = (frame) => frame.evaluate(() => [...document.querySelectorAll('input[name="cf-turnstile-response"]')].some((i) => i.value)).catch(() => false);
async function humanCheck(b) {
  const page = b.page;
  if (!page) return '';
  const notes = [];
  // Cloudflare's full-page "Just a moment..." usually clears by itself within a few seconds.
  const waiting = () => page.title().then((t) => /^(just a moment|attention required|un instant)/i.test(t), () => false);
  if (await waiting()) {
    for (let i = 0; i < 15 && await waiting(); i++) await page.waitForTimeout(1000);
    await settle(page);
    notes.push('Fleet waited for the Cloudflare check page.');
  }
  for (const frame of page.frames()) {
    const kind = CHECKS.find((c) => c.url.test(frame.url()));
    if (!kind || tried.has(frame) || /size=invisible/.test(frame.url())) continue;
    try {
      const el = await frame.frameElement();
      if (!(await el.isVisible())) continue;
      await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      const box = await el.boundingBox();
      if (!box || box.width < 20 || box.height < 20) continue;
      if (kind.box) {
        const cb = frame.locator(kind.box);
        if (!(await cb.count())) continue;
        tried.add(frame);
        await cb.click({ timeout: 5000 });
        const ok = await frame.locator(kind.done).waitFor({ timeout: 8000 }).then(() => true, () => false);
        notes.push(ok ? `Fleet ticked the ${kind.name} "I am human" box for you.`
          : `Fleet clicked the ${kind.name} "I am human" box, but it wants more (probably a picture puzzle). Take a screenshot to see it.`);
      } else {
        // Turnstile often passes on its own; give it a moment, then click its box (its inside can't be reached, so by position).
        const host = el && await el.ownerFrame();
        await page.waitForTimeout(2500);
        if (!host || await turnstileDone(host)) continue;
        const now = await el.boundingBox();
        if (!now) continue;
        tried.add(frame);
        await page.mouse.click(now.x + 30, now.y + now.height / 2);
        await page.waitForTimeout(4000);
        notes.push(await turnstileDone(host) ? 'Fleet ticked the Cloudflare "I am human" box for you.'
          : 'Fleet clicked the Cloudflare "I am human" box; it may still be checking. Use browser_wait if the page has not moved on.');
      }
    } catch { /* a widget that vanished or moved mid-check is fine to skip */ }
  }
  if (notes.length) await settle(page);
  return notes.join('\n');
}

// ---- tools ----
const str = (description) => ({ type: 'string', description });
const REF = str('Element ref from the latest page snapshot, e.g. "e12"');
const KEYS = ['Enter', 'Tab', 'Shift+Tab', 'Escape', 'Space', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'];
const need = (b) => { if (!b.page) throw fail(400, 'No page is open. Use browser_open first.'); return b.page; };
const TOOLS = {
  browser_open: { d: 'Open a web page in your own browser. Returns a snapshot of the page with element refs. Sign-ins are remembered between turns. "I am human" check boxes (reCAPTCHA, hCaptcha, Cloudflare) are clicked for you automatically after every action.', p: { url: str('http(s) address') }, r: ['url'],
    async run(b, { url }) {
      if (!/^https?:\/\//i.test(url)) throw fail(400, 'Only http and https addresses can be opened.');
      const page = b.page || await b.context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded' }); await settle(page);
    } },
  browser_read: { d: 'Read the current page again, at greater length.', p: {}, max: 60000, async run(b) { need(b); } },
  browser_click: { d: 'Click an element.', p: { ref: REF }, r: ['ref'], async run(b, { ref }) { await need(b).getByRef(ref).click(); if (b.page) await settle(b.page); } },
  browser_type: { d: 'Replace the text in a field. For saved usernames and passwords use fill_login instead.', p: { ref: REF, text: str('Text to enter'), submit: { type: 'boolean', description: 'Press Enter afterwards' } }, r: ['ref', 'text'],
    async run(b, { ref, text, submit }) { const el = need(b).getByRef(ref); await el.fill(String(text)); if (submit) await el.press('Enter'); await settle(b.page); } },
  browser_select: { d: 'Choose an option in a dropdown.', p: { ref: REF, option: str('Label or value of the option') }, r: ['ref', 'option'], async run(b, { ref, option }) { await need(b).getByRef(ref).selectOption(option); await settle(b.page); } },
  browser_press: { d: 'Press a key.', p: { key: { type: 'string', enum: KEYS } }, r: ['key'],
    async run(b, { key }) { if (!KEYS.includes(key)) throw fail(400, 'That key is not available.'); await need(b).keyboard.press(key); if (b.page) await settle(b.page); } },
  browser_wait: { d: 'Wait up to 30 seconds, then read the page.', p: { seconds: { type: 'number' } }, r: ['seconds'], async run(b, { seconds }) { await need(b).waitForTimeout(Math.min(30, Math.max(0, Number(seconds) || 1)) * 1000); } },
  browser_back: { d: 'Go back one page.', p: {}, async run(b) { await need(b).goBack({ waitUntil: 'domcontentloaded' }); await settle(b.page); } },
  browser_tabs: { d: 'List open tabs, or switch to one.', p: { switch_to: { type: 'integer', description: 'Tab number to switch to' } },
    async run(b, { switch_to: n }) {
      const pages = b.context.pages();
      if (n) { if (!pages[n - 1]) throw fail(400, 'No such tab.'); b.page = pages[n - 1]; await b.page.bringToFront(); return; }
      return { only: pages.map((p, i) => `${i + 1}. ${p.url()}${p === b.page ? ' (current)' : ''}`).join('\n') || 'No tabs are open.' };
    } },
  browser_screenshot: { d: 'See the current page as an image. Password fields are covered.', p: { full_page: { type: 'boolean' } },
    async run(b, { full_page: full }) { need(b); return { image: await screenshot(b, full) }; } },
  list_logins: { d: 'List the logins saved in the vault, shared by all agents (websites and usernames, never passwords).', p: {}, plain: true,
    run: (agent) => { const l = visible(agent); return l.length ? l.map((x) => `${x.id}: ${x.sites.map(siteText).join(', ')}, username ${x.username || '(none)'}`).join('\n') : 'No logins are saved yet. Use request_login to ask the user for one.'; } },
  request_login: { d: 'Ask the user to save a login in the vault. Shows a button in the chat that opens a private form; you never see the password. End your turn after this.', p: { site: str('Domain of the sign-in page, e.g. "example.com"'), reason: str('A few words on what it is for') }, r: ['site'], plain: true,
    run: () => 'The user now sees an “Add login” button in the chat. Say briefly what you need and end your turn. Fleet starts you again by itself once it is saved, so do not ask them to message you.' },
  fill_login: { d: 'Put a saved username and/or password straight into fields on the current page, without showing them to you. Only works on the website the login was saved for. If the site asks for the username first and the password on the next step, call it twice.', p: { login: str('Login id from list_logins'), username_ref: REF, password_ref: REF, submit: { type: 'boolean', description: 'Press Enter afterwards' } }, r: ['login'],
    async run(b, args, agent) { need(b); return { note: await fillLogin(b, agent, args) }; } },
};
const queues = new Map(); // agent id -> last call; one browser action at a time
// The page as it looked after an agent's last browser step, shown in the thread (GET /shot/<agent>, taken once).
const shots = new Map();
async function keepShot(b, agent, image) {
  const shot = image || (b.page && await screenshot(b, false).catch(() => null));
  if (shot) shots.set(agent, shot); else shots.delete(agent);
}
async function callTool(agent, name, args) {
  const tool = Object.hasOwn(TOOLS, name) && TOOLS[name];
  if (!tool) throw fail(404, 'Unknown tool');
  if (tool.plain) return [{ type: 'text', text: tool.run(agent, args) }];
  const b = await browserFor(agent);
  b.busy = true;
  shots.delete(agent);
  try {
    const r = await tool.run(b, args, agent) || {};
    if (r.image) { await keepShot(b, agent, args.full_page ? null : r.image); return [{ type: 'image', data: r.image.toString('base64'), mimeType: 'image/jpeg' }]; }
    if (r.only) { await keepShot(b, agent); return [{ type: 'text', text: scrub(r.only) }]; }
    const note = [r.note, await humanCheck(b).catch(() => '')].filter(Boolean).join('\n');
    const text = scrub(`${note ? note + '\n\n' : ''}${await describePage(b, tool.max)}`);
    await keepShot(b, agent);
    return [{ type: 'text', text }];
  } catch (e) { await keepShot(b, agent); throw e; } finally { b.busy = false; b.used = Date.now(); }
}
function queued(agent, fn) {
  const next = (queues.get(agent) || Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  queues.set(agent, tail);
  tail.then(() => { if (queues.get(agent) === tail) queues.delete(agent); });
  return next;
}

// ---- MCP over plain HTTP: one JSON-RPC request, one JSON answer ----
async function mcp(agent, m) {
  const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fleet', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.d, inputSchema: { type: 'object', properties: t.p, required: t.r || [] } })) });
    case 'tools/call':
      try { return reply({ content: await queued(agent, () => callTool(agent, m.params.name, m.params.arguments || {})) }); } catch (e) {
        // Playwright errors can quote the text being typed, so they are scrubbed and cut to the first line.
        return reply({ isError: true, content: [{ type: 'text', text: scrub(e.plain ? e.message : String(e.message).split('\n')[0]) }] });
      }
    default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  }
}

async function body(req) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 1e6) throw fail(413, 'Too large'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw fail(400, 'Bad request'); }
}
const server = http.createServer(async (req, res) => {
  const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
  try {
    // Pages open in this container's browser can reach this port; a custom header keeps them out (no CORS).
    if (req.headers['x-fleet'] !== '1') throw fail(403, 'Forbidden');
    const [, kind, id] = new URL(req.url, 'http://x').pathname.split('/');
    if (kind === 'mcp' && /^[a-f0-9]+$/.test(id || '')) {
      if (req.method !== 'POST') throw fail(405, 'Method not allowed');
      const m = await body(req);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      return send(200, await mcp(id, m));
    }
    if (kind === 'shot' && /^[a-f0-9]+$/.test(id || '') && req.method === 'GET') {
      const shot = shots.get(id); shots.delete(id);
      if (!shot) throw fail(404, 'No picture');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); return res.end(shot);
    }
    if (kind === 'logins' && req.method === 'GET') return send(200, logins.map(publicLogin));
    if (kind === 'logins' && req.method === 'POST') return send(201, addLogin(await body(req)));
    if (kind === 'logins' && id && req.method === 'DELETE') { save(logins.filter((l) => l.id !== id)); return send(200, { ok: true }); }
    if (kind === 'mail' && !id) {
      if (req.method === 'GET') return send(200, { ...mail.status(), queue: mail.queue() });
      if (req.method === 'POST') return send(201, await mail.connect(await body(req)));
      if (req.method === 'DELETE') return send(200, mail.disconnect());
    }
    if (kind === 'mail' && id && req.method === 'GET') return send(200, mail.read(id));
    if (kind === 'mail' && id && req.method === 'DELETE') return send(200, mail.done(id));
    if (kind === 'agents' && /^[a-f0-9]+$/.test(id || '') && req.method === 'DELETE') {
      await closeBrowser(id);
      fs.rmSync(path.join(PROFILES, id), { recursive: true, force: true });
      return send(200, { ok: true });
    }
    throw fail(404, 'Not found');
  } catch (e) {
    if (!e.plain) console.error(scrub(e.stack || e));
    if (!res.headersSent) send(e.plain ? e.code : 500, { error: e.plain ? e.message : 'The vault hit a problem.' });
  }
});
server.listen(PORT, '0.0.0.0', () => console.log(`vault and browser listening on ${PORT}`));
process.on('SIGTERM', async () => { server.close(); await Promise.race([Promise.all([...browsers.keys()].map(closeBrowser)), new Promise((r) => setTimeout(r, 5000))]); process.exit(0); });
