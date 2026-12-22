'use strict';
// Forwarded email: collected from the vault container, shown silently to every agent, delivered to the ones that want it.
// DATA/mail/index.json lists recent emails; DATA/mail/<id>/ holds an email's attachments until it has been handed out.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const runner = require('./runner');

const ROOT = path.join(store.DATA, 'mail');
const INDEX = path.join(ROOT, 'index.json');
const KEEP = 40;
const MAX_ASKING = 2; // each is a Claude Code process, on top of the ones doing real work
const MAX_TRIES = 3;
const MAX_TEXT = 60000;

let items = [];
let deliver, changed, vault;
let asking = 0, collecting = false;
let state = { connected: false };

const save = () => { fs.writeFileSync(INDEX + '.tmp', JSON.stringify(items)); fs.renameSync(INDEX + '.tmp', INDEX); };
const safeName = (n) => path.basename(String(n)).replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^\.+/, '').slice(-100) || 'attachment';

function view() {
  return { ...state, recent: items.map((m) => {
    const c = Object.entries(m.checks || {});
    const pick = (s) => c.filter(([id, x]) => x.state === s && store.agents.has(id)).map(([id]) => id);
    return { id: m.id, at: m.at, from: m.from, subject: m.subject, ignored: !!m.ignored, why: m.why, took: pick('yes'), failed: pick('failed'), asking: pick('ask').length };
  }) };
}

async function collect() {
  if (collecting) return;
  collecting = true;
  try {
    const now = await vault('GET', '/mail');
    const { queue, ...rest } = now;
    const moved = rest.connected !== state.connected || rest.error !== state.error;
    state = rest;
    for (const id of queue || []) {
      if (!items.some((m) => m.id === id)) receive(await vault('GET', `/mail/${id}`));
      await vault('DELETE', `/mail/${id}`); // only once it is safely stored here
    }
    if (moved) changed();
  } catch (e) { if (typeof e.code !== 'number') console.error('mail:', e); } finally { collecting = false; }
}

function receive(m) {
  const item = { id: m.id, at: m.at, from: m.from, subject: m.subject };
  if (m.auto) item.auto = true;
  if (m.ignored) { item.ignored = true; item.why = m.why; }
  else {
    item.text = m.text.length > MAX_TEXT ? m.text.slice(0, MAX_TEXT) + '\n[cut here, the email is longer]' : m.text;
    const dir = path.join(ROOT, m.id), used = new Set();
    item.files = m.files.map((f) => {
      let name = safeName(f.name);
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${i}-${safeName(f.name)}`;
      used.add(name.toLowerCase());
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), Buffer.from(f.data, 'base64'));
      return name;
    });
    item.checks = {};
    // An agent that has never been told anything has no job to compare the email with.
    for (const a of store.agents.values()) if (a.messages.length || a.meta.instructions) item.checks[a.id] = { state: 'ask', tries: 0, after: 0 };
  }
  items.unshift(item);
  for (const old of items.slice(KEEP)) fs.rmSync(path.join(ROOT, old.id), { recursive: true, force: true });
  items = items.slice(0, KEEP);
  save(); changed(); pump();
}

function pump() {
  // Oldest email first, so an agent gets them in the order they came.
  for (const m of [...items].reverse()) for (const [id, c] of Object.entries(m.checks || {})) {
    if (asking >= MAX_ASKING) return;
    if (c.state !== 'ask' || c.busy || Date.now() < c.after) continue;
    const a = store.agents.get(id);
    if (!a) { delete m.checks[id]; settle(m); continue; }
    c.busy = true; asking++;
    runner.consider(a, m).then((yes) => {
      if (yes && store.agents.has(id)) deliver(a, m, path.join(ROOT, m.id));
      c.state = yes ? 'yes' : 'no';
    }).catch((e) => {
      console.error(`mail: could not ask ${id}:`, e.message);
      c.tries++; c.after = Date.now() + c.tries * 60000;
      if (c.tries >= MAX_TRIES) c.state = 'failed';
    }).finally(() => { delete c.busy; asking--; settle(m); pump(); });
  }
}
// The text and attachments are only needed until everyone has answered; agents that took it have their own copy.
function settle(m) {
  if (!Object.values(m.checks).some((c) => c.state === 'ask')) { fs.rmSync(path.join(ROOT, m.id), { recursive: true, force: true }); delete m.text; delete m.files; }
  save(); changed();
}

function init(opts) {
  ({ deliver, changed, vault } = opts);
  fs.mkdirSync(ROOT, { recursive: true });
  items = store.readJson(INDEX, []);
  for (const m of items) for (const c of Object.values(m.checks || {})) delete c.busy;
  collect(); pump();
  setInterval(() => { collect(); pump(); }, 10000).unref();
}

module.exports = { init, view, collect };
