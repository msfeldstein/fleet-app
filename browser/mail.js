// The mailbox agents get forwarded email from: a Gmail account made just for Fleet, read over IMAP with its app password.
// Never the user's primary account: keep that password out of this container. Only messages
// provably sent, or auto-forwarded, by a verified sender are queued for "web" to collect.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { convert } = require('html-to-text');

const POLL_MS = 60 * 1000;
const AUTH_RETRY_MS = 15 * 60 * 1000;
const MAX_BYTES = 30 * 1024 * 1024;
const ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const MAX_TEXT = 20000, LONG_LINK = 150;
const lower = (s) => String(s || '').trim().toLowerCase();
// Gmail ignores dots in its own addresses.
const same = (a, b) => { const n = (s) => lower(s).replace(/^([^@]+)@(gmail|googlemail)\.com$/, (_, l) => `${l.replace(/\./g, '')}@gmail.com`); return n(a) === n(b); };

// A Gmail filter that auto-forwards keeps the original From, but Google sends the copy with the envelope sender
// me+caf_=agents=gmail.com@gmail.com. SPF passing for that proves it left the forwarding account; X-Forwarded-For proves nothing.
// `headers` is the raw header block. Returns null (not such a forward), 'unverified' (original sender not confirmed) or 'ok'.
function autoForward(b, headers) {
  const lines = String(headers || '').replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  // Only the topmost one is Google's own.
  const top = lines.find((l) => /^authentication-results:/i.test(l)) || '';
  if (!/^authentication-results:\s*mx\.google\.com\s*;/i.test(top)) return null;
  // Parts of this line quote text the sender chose, so anything appearing twice is an attempt to smuggle in a result.
  if ((top.match(/smtp\.mailfrom=/gi) || []).length !== 1 || /smtp\.helo=/i.test(top)) return null;
  const spf = top.match(/;\s*spf=pass\s+(?:\([^()]*\)\s*)?smtp\.mailfrom="?([^\s";]+)"?\s*(?:;|$)/i);
  const env = spf && spf[1].match(/^([^@+]+)\+caf_=([^@]+)=([^@=]+)@([^@]+)$/i);
  if (!env || !same(`${env[2]}@${env[3]}`, b.account) || !b.senders.some((s) => same(s, `${env[1]}@${env[4]}`))) return null;
  const results = top.replace(/\([^()]*\)/g, '').match(/\bdmarc=\w+/gi) || [];
  return results.length === 1 && lower(results[0]) === 'dmarc=pass' ? 'ok' : 'unverified';
}

// Marketing-style emails are mostly tracking links and invisible padding. Nothing is lost: what is taken out goes in a file.
function slim(raw) {
  const links = [], files = [];
  const file = (name, s) => files.push({ name, type: 'text/plain', data: Buffer.from(s).toString('base64') });
  let text = raw.replace(/[­͏​‌⁠﻿]/g, '').replace(/[ \t  ]+/g, ' ').replace(/ ?\r?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  text = text.replace(/https?:\/\/[^\s\]<>"]+/g, (url) => {
    if (url.length < LONG_LINK) return url;
    if (!links.includes(url)) links.push(url);
    return `link ${links.indexOf(url) + 1} in long-links.txt, ${url.split('/')[2].slice(0, 80)}`;
  });
  if (links.length) file('long-links.txt', links.map((l, i) => `${i + 1}. ${l}`).join('\n'));
  if (text.length > MAX_TEXT) { file('full-text.txt', text); text = `${text.slice(0, MAX_TEXT)}\n[cut here, the rest is in full-text.txt]`; }
  return { text, files };
}

module.exports = (dir, fail) => {
  const FILE = path.join(dir, 'mail.json'), QUEUE = path.join(dir, 'mail');
  fs.mkdirSync(QUEUE, { recursive: true, mode: 0o700 });
  let box = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
  let polling = null, next = 0;
  const write = (file, value) => { fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); };
  const save = () => write(FILE, box);

  const status = () => (box ? { connected: true, address: box.account, senders: box.senders, checkedAt: box.checkedAt, error: box.error || null } : { connected: false });

  async function open(b, fn) {
    const client = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: b.account, pass: b.password }, logger: false, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000 });
    client.on('error', () => {}); // also rejects the pending command; without a listener it would crash the vault
    try {
      await client.connect();
      // Spam too: nobody opens this mailbox, so a forwarded email that lands there would just vanish.
      const spam = (await client.list()).find((f) => f.specialUse === '\\Junk');
      for (const folder of ['INBOX', ...(spam ? [spam.path] : [])]) {
        await client.mailboxOpen(folder, { readOnly: true });
        await fn(client, folder);
      }
    } finally { await Promise.race([client.logout().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]); client.close(); }
  }
  function explain(e) {
    if (e.authenticationFailed) return 'Google refused the sign-in. Check the address and make a new app password.';
    return 'Could not reach Gmail.';
  }

  // Only what arrives from now on.
  const start = (c) => ({ validity: String(c.mailbox.uidValidity), last: c.mailbox.uidNext - 1 });

  async function connect(b) {
    const account = lower(b.account), password = String(b.password || '').replace(/\s+/g, '');
    if (!ADDRESS.test(account) || account.includes('+')) throw fail(400, 'Enter the Gmail address you made for your agents.');
    if (!/^[a-z]{16}$/i.test(password)) throw fail(400, 'That is not an app password. It has 16 letters; your normal Google password does not work here.');
    const senders = [...new Set(String(b.senders || '').split(/[\s,;]+/).map(lower).filter(Boolean))].slice(0, 10);
    const bad = senders.find((s) => !ADDRESS.test(s));
    if (bad) throw fail(400, `“${bad}” is not an email address.`);
    if (!senders.length) throw fail(400, 'Enter the address you will forward from.');
    if (senders.includes(account)) throw fail(400, 'Use a separate Gmail account for your agents, not the one you forward from.');
    const fresh = { account, password, senders, seen: [], folders: {} };
    try {
      await open(fresh, async (c, folder) => { fresh.folders[folder] = start(c); });
    } catch (e) { throw fail(400, explain(e)); }
    fresh.checkedAt = new Date().toISOString();
    box = fresh; save();
    next = Date.now() + 5000;
    return status();
  }
  function disconnect() {
    box = null;
    fs.rmSync(FILE, { force: true });
    for (const f of fs.readdirSync(QUEUE)) fs.rmSync(path.join(QUEUE, f), { force: true });
    return status();
  }

  // Agents have a shell, so a stranger who guesses the address must not reach them, and From alone is easily forged.
  // Accepted: a listed sender that passed DMARC at Google, or an auto-forward from a listed sender's account (above).
  function fromOwner(b, mail) {
    const from = (mail.from && mail.from.value) || [];
    if (from.length !== 1 || !b.senders.includes(lower(from[0].address))) return false;
    // Only the topmost header is Google's; the sender could have added others below it.
    const top = mail.headerLines.find((h) => h.key === 'authentication-results');
    return !!top && /^authentication-results:\s*mx\.google\.com\s*;/i.test(top.line) && /;\s*dmarc=pass\b/i.test(top.line.replace(/\([^)]*\)/g, ''));
  }
  // `why` it was turned away: 'sender', 'unverified' or 'large'.
  function enqueue(m, mail, why, auto) {
    const id = crypto.randomBytes(8).toString('hex');
    const item = { id, at: new Date(m.internalDate || Date.now()).toISOString(), from: lower(mail.from && mail.from.value[0] && mail.from.value[0].address).slice(0, 200), subject: String(mail.subject || '').slice(0, 300) };
    if (why) { item.ignored = true; item.why = why; }
    else {
      if (auto) item.auto = true;
      // From the HTML when there is any: mailparser leaves .text empty or partial for some mixes of parts.
      const slimmed = slim(mail.html ? convert(mail.html, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { ignoreHref: false, hideLinkHrefIfSameAsText: true } }] }) : String(mail.text || ''));
      item.text = slimmed.text;
      item.files = mail.attachments.filter((f) => !f.related || f.size > 20000) // small embedded images are logos and spacers
        .map((f) => ({ name: f.filename || 'attachment', type: f.contentType, data: f.content.toString('base64') })).concat(slimmed.files);
    }
    write(path.join(QUEUE, `${id}.json`), item);
  }

  async function check(b) {
    await open(b, async (c, folder) => {
      const at = b.folders[folder];
      if (!at || at.validity !== String(c.mailbox.uidValidity)) { b.folders[folder] = start(c); return; }
      const found = [];
      // "n:*" always includes the newest message, hence the filter.
      for await (const m of c.fetch(`${at.last + 1}:*`, { uid: true, envelope: true, size: true, internalDate: true, headers: ['authentication-results'] }, { uid: true })) if (m.uid > at.last) found.push(m);
      for (const m of found.sort((x, y) => x.uid - y.uid)) {
        const key = m.envelope.messageId || `${folder}:${m.uid}`;
        const known = (m.envelope.from || []).some((f) => b.senders.includes(lower(f.address)));
        const auto = known ? null : autoForward(b, m.headers);
        // Real spam is not worth a line in the list; anything else that is turned away gets one.
        if (!b.seen.includes(key) && (known || auto || folder === 'INBOX')) {
          const why = !known && !auto ? 'sender' : auto === 'unverified' ? 'unverified' : m.size > MAX_BYTES ? 'large' : null;
          if (why) enqueue(m, { from: { value: m.envelope.from || [] }, subject: m.envelope.subject }, why);
          else {
            const full = await c.fetchOne(String(m.uid), { source: true }, { uid: true });
            const mail = full && full.source && await simpleParser(full.source, { skipImageLinks: true });
            if (box !== b) return; // disconnected meanwhile
            if (mail) enqueue(m, mail, auto || fromOwner(b, mail) ? null : 'unverified', !!auto);
          }
          b.seen = [...b.seen, key].slice(-200);
        }
        at.last = m.uid; if (box === b) save();
      }
    });
  }
  function tick() {
    if (!box || polling || Date.now() < next) return;
    const b = box;
    polling = check(b).then(() => { b.error = null; b.checkedAt = new Date().toISOString(); next = Date.now() + POLL_MS; }, (e) => {
      b.error = explain(e);
      if (!e.authenticationFailed) console.error('mail:', e.code || e.message);
      next = Date.now() + (e.authenticationFailed ? AUTH_RETRY_MS : POLL_MS);
    }).then(() => { if (box === b) save(); }).catch((e) => console.error('mail:', e.message)).finally(() => { polling = null; });
  }
  setInterval(tick, 2000).unref();

  const fileOf = (id) => { const f = path.join(QUEUE, `${id}.json`); if (!/^[a-f0-9]+$/.test(id) || !fs.existsSync(f)) throw fail(404, 'Not found'); return f; };
  return {
    status, connect, disconnect,
    queue: () => fs.readdirSync(QUEUE).filter((f) => /^[a-f0-9]+\.json$/.test(f)).map((f) => f.slice(0, -5)),
    read: (id) => JSON.parse(fs.readFileSync(fileOf(id), 'utf8')),
    done: (id) => { fs.rmSync(fileOf(id)); return { ok: true }; },
  };
};
Object.assign(module.exports, { autoForward, slim }); // for testing
