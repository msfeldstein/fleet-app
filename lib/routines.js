'use strict';
// Timers agents set for themselves in workspace/routines.json. When one is due, its prompt is posted in the agent's
// thread like a message, which wakes the agent. When each is next due is kept in meta.routines, so it survives restarts.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const FILE = 'routines.json';
const MAX = 20;
const MIN_EVERY = 15; // minutes; every wake is a full Claude turn
const MAX_LATE = 2 * 3600e3; // a repeating routine missed by more than this (Pi was off) waits for its next time
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const fileOf = (a) => path.join(store.workspaceOf(a), FILE);
const raw = (a) => { try { return fs.readFileSync(fileOf(a), 'utf8'); } catch { return ''; } };
const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

// ---- reading what the agent wrote ----
function clock(v) { // minutes after midnight
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v));
  if (!m) throw new Error(`"${v}" is not a time like "08:00" (24-hour)`);
  return m[1] * 60 + +m[2];
}
function parse(r) {
  if (!r || typeof r !== 'object') throw new Error('is not an object');
  if (typeof r.id !== 'string' || !/^[\w-]{1,40}$/.test(r.id)) throw new Error('needs an "id" of letters, digits, - or _');
  if (typeof r.prompt !== 'string' || !r.prompt.trim()) throw new Error('needs a "prompt"');
  if (['at', 'every_minutes', 'once'].filter((k) => r[k] !== undefined).length !== 1) throw new Error('needs exactly one of "at", "every_minutes" or "once"');
  const s = {};
  if (r.once !== undefined) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(String(r.once)) || Number.isNaN(Date.parse(r.once))) throw new Error('"once" must look like "2027-01-31T09:00"');
    if (r.days !== undefined || r.dates !== undefined || r.between !== undefined) throw new Error('"once" cannot be combined with days, dates or between');
    s.once = Date.parse(r.once);
  } else {
    s.days = [...new Set(list(r.days).map((d) => {
      const i = DAYS.indexOf(String(d).toLowerCase().slice(0, 3));
      if (i < 0) throw new Error(`"${d}" is not a day like "mon"`);
      return i;
    }))].sort();
    s.dates = [...new Set(list(r.dates).map((d) => {
      if (!Number.isInteger(d) || d < 1 || d > 31) throw new Error('"dates" must be days of the month, 1 to 31');
      return d;
    }))].sort((x, y) => x - y);
    if (r.at !== undefined) {
      if (r.between !== undefined) throw new Error('"between" only goes with "every_minutes"');
      s.at = [...new Set(list(r.at).map(clock))].sort((x, y) => x - y);
      if (!s.at.length) throw new Error('"at" is empty');
    } else {
      if (!Number.isFinite(r.every_minutes) || r.every_minutes < MIN_EVERY) throw new Error(`"every_minutes" must be a number, at least ${MIN_EVERY}`);
      s.every = r.every_minutes;
      if (r.between !== undefined) {
        if (list(r.between).length !== 2) throw new Error('"between" must be two times, like ["08:00", "22:00"]');
        s.between = r.between.map(clock);
        if (s.between[0] >= s.between[1]) throw new Error('"between" must start before it ends, on the same day');
      }
    }
    if (!next(s, Date.now())) throw new Error('never comes due');
  }
  return { id: r.id, title: String(r.title || r.id).trim().slice(0, 60), prompt: r.prompt.trim().slice(0, 8000), when: s };
}
function read(a) {
  const text = raw(a);
  if (!text.trim()) return { routines: [], problems: [] };
  let items;
  try {
    items = JSON.parse(text).routines;
    if (!Array.isArray(items)) throw new Error('missing the "routines" list');
  } catch (e) { return { routines: [], problems: [e.message], broken: true }; }
  const routines = [], problems = [];
  items.forEach((r, i) => {
    try {
      const x = parse(r);
      if (routines.some((o) => o.id === x.id)) throw new Error('has the same id as another one');
      if (routines.length >= MAX) throw new Error(`is over the limit of ${MAX} routines`);
      routines.push(x);
    } catch (e) { problems.push(`${r && r.id ? `"${r.id}"` : `Routine ${i + 1}`} ${e.message}`); }
  });
  return { routines, problems };
}

// ---- when it is due (container's local time) ----
const dayOk = (s, d) => (!s.days.length || s.days.includes(d.getDay())) && (!s.dates.length || s.dates.includes(d.getDate()));
function nextClock(s, times, after) {
  const from = new Date(after);
  for (let i = 0; i < 3000; i++) { // far enough for "the 29th, if a Monday"
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    if (!dayOk(s, day)) continue;
    for (const m of times) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, m).getTime();
      if (t > after) return t;
    }
  }
  return null;
}
function next(s, now, last) {
  if (s.once) return s.once;
  if (s.at) return nextClock(s, s.at, now);
  const step = s.every * 60000;
  let t = (last || now) + step;
  if (t <= now) t = now + step;
  const d = new Date(t), m = d.getHours() * 60 + d.getMinutes();
  if (dayOk(s, d) && (!s.between || (m >= s.between[0] && m <= s.between[1]))) return t;
  return nextClock(s, [s.between ? s.between[0] : 0], now);
}

// Matches the file against meta.routines and works out the due time of anything new or changed.
function plan(a) {
  const found = read(a), { routines, problems, broken } = found;
  const state = a.meta.routines || {};
  if (broken) return found; // probably being edited: keep what is known
  const fresh = {};
  for (const r of routines) {
    const sig = JSON.stringify(r.when), old = state[r.id];
    if (old && old.sig === sig) fresh[r.id] = old;
    else if (r.when.once && r.when.once <= Date.now()) { problems.push(`"${r.id}" is set for a time that has already passed`); continue; }
    else fresh[r.id] = { sig, next: next(r.when, Date.now()), last: old && old.last };
    r.state = fresh[r.id];
  }
  if (JSON.stringify(fresh) !== JSON.stringify(state)) { a.meta.routines = fresh; store.saveMeta(a); }
  return { routines: routines.filter((r) => r.state), problems };
}

function remove(a, id) {
  let data; try { data = JSON.parse(raw(a)); } catch { return false; }
  if (!Array.isArray(data.routines)) return false;
  const left = data.routines.filter((r) => !r || r.id !== id);
  if (left.length === data.routines.length) return false;
  const file = fileOf(a);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ ...data, routines: left }, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
  return true;
}

function tick(fire) {
  for (const a of store.agents.values()) {
    for (const r of plan(a).routines) {
      const now = Date.now(), due = r.state.next;
      if (!due || now < due) continue;
      const late = now - due;
      r.state.next = r.when.once ? null : next(r.when, now, due);
      const skip = !r.when.once && late > MAX_LATE;
      if (!skip) r.state.last = store.now();
      store.saveMeta(a); // before firing, so a crash can't make it fire over and over
      if (r.when.once) { try { remove(a, r.id); } catch (e) { console.error('routines:', e.message); } }
      if (!skip) fire(a, r, late > 5 * 60000 ? new Date(due).toISOString() : null);
    }
  }
}

// ---- for the app ----
const time = (m) => new Date(2000, 0, 1, 0, m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const join = (x) => (x.length < 2 ? x.join('') : `${x.slice(0, -1).join(', ')} and ${x[x.length - 1]}`);
function describe(s) {
  if (s.once) return 'Once';
  const n = s.days.join('');
  const days = n === '12345' ? 'weekdays' : n === '06' ? 'weekends' : s.days.length && s.days.length < 7 ? join(s.days.map((d) => DAY_NAMES[d])) : '';
  const dates = s.dates.length ? `day ${join(s.dates)} of the month` : '';
  const which = [days, dates].filter(Boolean).join(', if on ');
  if (s.at) return `${which ? which[0].toUpperCase() + which.slice(1) : 'Every day'} at ${join(s.at.map(time))}`;
  const every = s.every % 60 ? `${s.every} minutes` : s.every === 60 ? 'hour' : `${s.every / 60} hours`;
  return `Every ${every}${s.between ? `, ${time(s.between[0])} to ${time(s.between[1])}` : ''}${which ? `, ${which}` : ''}`;
}
function info(a) {
  const { routines, problems } = plan(a);
  return {
    problem: problems.length > 0,
    list: routines.filter((r) => r.state.next).map((r) => ({ id: r.id, title: r.title, when: describe(r.when), next: new Date(r.state.next).toISOString(), last: r.state.last || null })),
  };
}

module.exports = { init: (fire) => setInterval(() => tick(fire), 10000).unref(), raw, info, remove, problems: (a) => plan(a).problems, _test: { parse, next, describe } };
