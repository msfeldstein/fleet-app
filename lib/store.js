'use strict';
// One folder per agent: DATA/agents/<id>/{meta.json, messages.json, workspace/}. The workspace is the agent's cwd.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NEW_AGENT_MODEL } = require('./models');

const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const ROOT = path.join(DATA, 'agents');
fs.mkdirSync(ROOT, { recursive: true });

const agents = new Map();
const newId = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();

function writeJson(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const dirOf = (a) => path.join(ROOT, a.id);
const workspaceOf = (a) => path.join(ROOT, a.id, 'workspace');
const saveMeta = (a) => { if (agents.has(a.id)) writeJson(path.join(dirOf(a), 'meta.json'), a.meta); };
const saveMessages = (a) => { if (agents.has(a.id)) writeJson(path.join(dirOf(a), 'messages.json'), a.messages); };

// A one-off edit left in the agent's folder as rewind.json, {ids, model}: takes those messages out (keeping a copy of the
// thread) and forgets the session, so the agent does not remember them. Done here because a running server would overwrite it.
function rewind(a) {
  const dir = path.join(ROOT, a.id), file = path.join(dir, 'rewind.json'), r = readJson(file, null);
  if (!r) return;
  writeJson(path.join(dir, `messages-before-rewind-${Date.now()}.json`), a.messages);
  a.messages = a.messages.filter((m) => !r.ids.includes(m.id));
  a.meta.pending = a.meta.pending.filter((id) => !r.ids.includes(id));
  a.meta.sessionId = null;
  if (r.model) a.meta.model = r.model;
  writeJson(path.join(dir, 'messages.json'), a.messages);
  writeJson(path.join(dir, 'meta.json'), a.meta);
  fs.unlinkSync(file);
}

function load() {
  for (const id of fs.readdirSync(ROOT)) {
    const meta = readJson(path.join(ROOT, id, 'meta.json'), null);
    if (!meta) continue;
    const a = { id, meta, messages: readJson(path.join(ROOT, id, 'messages.json'), []), run: null };
    rewind(a);
    agents.set(id, a);
    fs.mkdirSync(workspaceOf(a), { recursive: true });
    let cut = false;
    for (const m of a.messages) if (m.live) { m.live = false; m.error = 'Interrupted when Fleet restarted. Send a message to pick it back up.'; cut = true; }
    if (cut) saveMessages(a);
  }
}

function create() {
  const id = newId();
  const a = {
    id, messages: [], run: null,
    meta: { name: '', instructions: '', createdAt: now(), activeAt: now(), readAt: now(), sessionId: null, pending: [], mcp: [], model: NEW_AGENT_MODEL },
  };
  fs.mkdirSync(workspaceOf(a), { recursive: true });
  agents.set(id, a);
  saveMeta(a); saveMessages(a);
  return a;
}

// Deleted agents are moved aside, not erased.
function remove(a) {
  agents.delete(a.id);
  const trash = path.join(DATA, 'trash');
  fs.mkdirSync(trash, { recursive: true });
  fs.renameSync(dirOf(a), path.join(trash, `${a.id}-${Date.now()}`));
}

module.exports = { DATA, agents, load, create, remove, saveMeta, saveMessages, workspaceOf, readJson, newId, now };
