import { flag, lookOf, SHAPE_COUNT, COLOR_LIST } from './flag.js';
import { md, esc } from './md.js';

const $ = (id) => document.getElementById(id);

// Opening a sheet would otherwise focus (and outline) its first button, e.g. Done.
// Focus the sheet itself instead; code that wants a field focused does so afterwards.
const showModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function () {
  showModal.call(this);
  this.tabIndex = -1;
  this.focus({ preventScroll: true });
};
const app = $('app'), box = $('messages'), input = $('text');
const agents = new Map();
let current = null;      // id of the open agent
let messages = [];       // its thread
let siteOpen = false;
let shots = [];          // photos waiting to be sent (data URLs)
const drafts = {};
const seenSite = JSON.parse(localStorage.getItem('fleet.seenSite') || '{}');
const openSteps = new Set();

const STARTERS = [
  'Keep an eye on my 3D printer and make me a page with the current print',
  'Connect to an MCP server for me: ',
  'Research something for me and keep notes as you go: ',
];

// ---- talking to the server ----
async function call(method, path, body) {
  const res = await fetch('/api' + path, {
    method, headers: method === 'GET' ? {} : { 'X-Fleet': '1', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Fleet is not responding. Try again.'), { status: res.status });
  return data;
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text; $('toast').classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('on'), 4000);
}
const attempt = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) { console.error(e); toast(e instanceof TypeError ? 'Can’t reach Fleet. Check your connection.' : e.message); }
};

// ---- list ----
const nameOf = (a) => a.name || 'New agent';
function when(iso) {
  const d = new Date(iso), days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 864e5);
  if (days <= 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
// A date and time, past or future.
function moment(iso) {
  const d = new Date(iso), time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((new Date(iso).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
  const day = { '-1': 'yesterday', 0: 'today', 1: 'tomorrow' }[days] || d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day} at ${time}`;
}
const statusText = (a) => (a.status === 'working' ? 'Working…' : a.status === 'waiting' ? 'Waiting for a free slot…' : '');
// Search: agents whose name matches first, then messages that contain every word (from the server).
let query = '', found = [], foundFor = '', searchTimer, searchN = 0, jumpTo = null;
const words = (q) => q.toLowerCase().split(/\s+/).filter(Boolean);
function mark(text, q) {
  const ws = words(q).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!ws.length) return esc(text);
  return text.split(new RegExp(`(${ws.join('|')})`, 'gi')).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
}
function renderSearch() {
  const ws = words(query);
  const named = [...agents.values()].filter((a) => ws.every((w) => nameOf(a).toLowerCase().includes(w)))
    .sort((x, y) => (x.activeAt < y.activeAt ? 1 : -1));
  const hits = foundFor === query ? found.filter((h) => agents.has(h.agent)) : null;
  let html = '';
  if (named.length) html += `<h3 class="group">Agents</h3>` + named.map((a) => `
    <a class="entry${a.id === current ? ' on' : ''}" href="#/${a.id}" title="${esc(nameOf(a))}">
      ${flag(a.id, a.status === 'working', a.look)}
      <span class="line"><b>${mark(nameOf(a), query)}</b><time>${when(a.activeAt)}</time></span>
      <span class="line sub"><span>${esc(statusText(a) || a.preview || 'No messages yet')}</span></span>
    </a>`).join('');
  if (hits && hits.length) html += `<h3 class="group">Messages</h3>` + hits.map((h) => { const a = agents.get(h.agent); return `
    <a class="entry hit" href="#/${a.id}" data-message="${esc(h.message)}" title="${esc(nameOf(a))}">
      ${flag(a.id, false, a.look)}
      <span class="line"><b>${esc(nameOf(a))}</b><time>${when(h.at)}</time></span>
      <span class="line sub"><span>${h.role === 'user' ? 'You: ' : ''}${mark(h.snippet, query)}</span></span>
    </a>`; }).join('');
  if (!hits) html += '<p class="searching">Searching messages…</p>';
  else if (!named.length && !hits.length) html = `<p class="searching">Nothing matches “${esc(query.trim())}”.</p>`;
  $('agents').innerHTML = html;
}
function clearSearch() {
  if (!$('search').value) return;
  $('search').value = ''; $('search').dispatchEvent(new Event('input'));
}
$('search-clear').onclick = () => { clearSearch(); $('search').focus(); };
$('search').addEventListener('input', () => {
  $('search-clear').hidden = !$('search').value;
  query = $('search').value.trim() ? $('search').value : '';
  clearTimeout(searchTimer);
  renderList();
  if (!query) return;
  const q = query, n = ++searchN;
  searchTimer = setTimeout(async () => {
    try { const r = await call('GET', `/search?q=${encodeURIComponent(q.trim())}`); if (n === searchN) { found = r; foundFor = q; renderList(); } } catch { if (n === searchN) { found = []; foundFor = q; renderList(); } }
  }, 200);
});
$('search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { clearSearch(); $('search').blur(); } });
// Tapping a message result opens that chat scrolled to the message.
$('agents').addEventListener('click', (e) => {
  const el = e.target.closest('a.hit');
  if (!el) return;
  jumpTo = el.dataset.message;
  if (location.hash === el.getAttribute('href')) { e.preventDefault(); jump(); }
});
function jump() {
  if (!jumpTo) return;
  const el = [...box.children].find((x) => x.dataset.id === jumpTo);
  if (!el) return;
  jumpTo = null;
  el.scrollIntoView({ block: 'center' });
  el.classList.remove('found'); void el.offsetWidth; el.classList.add('found');
}
function renderList() {
  if (query && !app.classList.contains('slim')) return renderSearch();
  const sorted = [...agents.values()].sort((x, y) => (x.activeAt < y.activeAt ? 1 : -1));
  if (!sorted.length) {
    $('agents').innerHTML = '<div class="empty"><h2>No agents yet</h2><p>Each one is its own Claude Code thread, with its own memory, connections and, if it needs one, a page.</p><button class="primary" id="first">New agent</button></div>';
    $('first').onclick = newAgent;
    return;
  }
  $('agents').innerHTML = sorted.map((a) => `
    <a class="entry${a.id === current ? ' on' : ''}${a.unread ? ' unread' : ''}" href="#/${a.id}" title="${esc(nameOf(a))}">
      ${flag(a.id, a.status === 'working', a.look)}
      <span class="line"><b>${esc(nameOf(a))}</b><time>${when(a.activeAt)}</time></span>
      <span class="line sub"><span class="${a.status !== 'idle' ? 'busy' : ''}">${esc(statusText(a) || a.preview || 'No messages yet')}</span>${a.unread ? '<i class="dot" aria-label="New reply"></i>' : ''}</span>
    </a>`).join('');
}

// ---- thread ----
// What the agent's browser showed after a step; tap for full size.
const shotHtml = (name) => { const src = `/api/agents/${current}/files/browser-shots/${esc(name)}`; return `<a class="shot" href="${src}" target="_blank"><img src="${src}" alt="The page after this step" loading="lazy" onerror="this.parentElement.remove()"></a>`; };
function stepsHtml(steps, key, live) {
  const open = openSteps.has(key);
  const last = steps[steps.length - 1];
  const label = live ? last.label : steps.length === 1 ? last.label : `${steps.length} steps`;
  return `<details class="steps${live ? ' live' : ''}" data-key="${key}"${open ? ' open' : ''}><summary>${esc(label)}</summary><ol>${steps.map((s) =>
    `<li>${esc(s.label)}${s.detail ? `<code>${esc(s.detail)}</code>` : ''}${s.shot ? shotHtml(s.shot) : ''}</li>`).join('')}</ol></details>`;
}
// "[quiet]" is how an agent says a routine found nothing; don't flash it while it is being written.
const isQuiet = (p) => p.t === 'text' && '[quiet]'.startsWith(p.text.trim());
function messageHtml(m) {
  if (m.email) {
    const files = m.email.files.map((f) => `<li><a href="/api/agents/${current}/files/${f.split('/').map(encodeURIComponent).join('/')}?download" download>${esc(f.split('/').pop())}</a></li>`).join('');
    const key = `${m.id}:email`;
    return `<details class="email" data-key="${key}"${openSteps.has(key) ? ' open' : ''}><summary><small>Forwarded email</small><b>${esc(m.email.subject || 'No subject')}</b></summary>${files ? `<ul>${files}</ul>` : ''}<div>${esc(m.text || 'No text')}</div></details>`;
  }
  if (m.routine) {
    const key = `${m.id}:routine`;
    return `<details class="steps woke" data-key="${key}"${openSteps.has(key) ? ' open' : ''}><summary>${esc(m.routine.title)}, ${moment(m.at)}</summary><div>${esc(m.text)}</div></details>`;
  }
  if (m.role === 'user') {
    const pics = (m.images || []).map((n) => `<img src="/api/agents/${current}/files/uploads/${n}" alt="Photo you sent">`).join('');
    return `${pics ? `<div class="pics">${pics}</div>` : ''}${m.text ? `<div class="bubble">${esc(m.text)}</div>` : ''}`;
  }
  let html = '';
  for (let i = 0; i < m.parts.length;) {
    if (m.live && isQuiet(m.parts[i])) { i++; continue; }
    if (m.parts[i].t === 'text') { html += `<div class="md">${md(m.parts[i].text, current)}</div>`; i++; continue; }
    if (m.parts[i].t === 'login') {
      const { site, reason } = m.parts[i++];
      html += `<div class="ask"><p><b>${esc(site)}</b>${reason ? `<br>${esc(reason)}` : ''}</p><button type="button" class="primary" data-site="${esc(site)}" data-reason="${esc(reason || '')}">Add login</button></div>`;
      continue;
    }
    const from = i; while (i < m.parts.length && m.parts[i].t === 'tool') i++;
    html += stepsHtml(m.parts.slice(from, i), `${m.id}:${from}`, m.live && i === m.parts.length);
  }
  const a = agents.get(current);
  const last = m.parts[m.parts.length - 1];
  if (m.live && (!last || isQuiet(last))) html += `<p class="note busy">${a && a.status === 'waiting' ? 'Waiting for a free slot…' : 'Working…'}</p>`;
  if (m.quiet) html += '<p class="note">Nothing to report</p>';
  if (m.stopped) html += '<p class="note">Stopped</p>';
  if (m.error) html += `<p class="note error">${esc(m.error)}</p>`;
  return html;
}
const nearEnd = () => box.scrollHeight - box.scrollTop - box.clientHeight < 90;
const toEnd = () => { box.scrollTop = box.scrollHeight; };
function put(m) {
  let el = box.querySelector(`[data-id="${m.id}"]`);
  if (!el) { el = document.createElement('article'); el.dataset.id = m.id; el.className = m.role; box.append(el); el.innerHTML = messageHtml(m); return; }
  const next = document.createElement('template'); next.innerHTML = messageHtml(m);
  morph(el, next.content);
}
// Update a message in place, so embedded pages (and pictures) don't reload while a reply streams in.
function morph(old, next) {
  const a = [...old.childNodes], b = [...next.childNodes];
  b.forEach((n, i) => {
    const o = a[i];
    if (!o) return old.append(n);
    if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) return o.replaceWith(n);
    if (o.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
    if (o.classList.contains('embed')) { if (o.dataset.src !== n.dataset.src) o.replaceWith(n); return; }
    if (o.outerHTML === n.outerHTML) return;
    if (o.nodeName === 'IFRAME' || o.nodeName === 'VIDEO' || o.nodeName === 'AUDIO') return o.replaceWith(n);
    for (const at of [...o.attributes]) if (!n.hasAttribute(at.name)) o.removeAttribute(at.name);
    for (const at of [...n.attributes]) if (o.getAttribute(at.name) !== at.value) o.setAttribute(at.name, at.value);
    morph(o, n);
  });
  for (let i = b.length; i < a.length; i++) a[i].remove();
}
// Embedded pages say how tall their content is (fit the frame to it), and can send a message to the chat
// (fleet.send(text)), posted as the user's own. Only from frames in the open chat, at most one every 1.5 s each.
const embedSent = new WeakMap();
addEventListener('message', (e) => {
  const d = e.data || {};
  const f = [...box.querySelectorAll('.embed iframe')].find((x) => x.contentWindow === e.source);
  if (!f) return;
  if (typeof d.fleetSend === 'string') {
    const text = d.fleetSend.trim().slice(0, 4000), id = current, now = Date.now();
    if (!text || !id || now - (embedSent.get(f) || 0) < 1500) return;
    embedSent.set(f, now);
    attempt(() => call('POST', `/agents/${id}/messages`, { text }))();
    return;
  }
  const h = d.fleetEmbedHeight;
  if (typeof h !== 'number' || !isFinite(h)) return;
  const stick = nearEnd();
  f.style.height = Math.round(Math.min(Math.max(h, 40), 1200)) + 'px';
  if (stick) toEnd();
});
function renderThread() {
  box.innerHTML = '';
  if (!messages.length) {
    box.innerHTML = `<div class="empty start"><h2>What should this agent do?</h2>${STARTERS.map((s) => `<button>${esc(s.replace(/: $/, ''))}</button>`).join('')}</div>`;
    box.querySelectorAll('button').forEach((b, i) => { b.onclick = () => { input.value = STARTERS[i]; grow(); input.focus(); }; });
    return;
  }
  messages.forEach(put);
  toEnd();
}
box.addEventListener('toggle', (e) => {
  const key = e.target.dataset && e.target.dataset.key;
  if (key) openSteps[e.target.open ? 'add' : 'delete'](key);
}, true);
box.addEventListener('load', (e) => { if (e.target.tagName === 'IMG' && box.scrollHeight - box.scrollTop - box.clientHeight < e.target.height + 120) toEnd(); }, true);

const dirty = new Set(); let frame = 0;
function redraw(m) {
  dirty.add(m);
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const stick = nearEnd();
    for (const x of dirty) if (messages.includes(x)) put(x);
    dirty.clear();
    if (stick) toEnd();
  });
}

function renderHeader() {
  const a = agents.get(current);
  if (!a) return;
  $('who').innerHTML = `${flag(a.id, a.status === 'working', a.look)}<span><b>${esc(nameOf(a))}</b></span>`;
  $('who').setAttribute('aria-label', `${nameOf(a)}, details`);
  $('open-site').hidden = !a.site || siteOpen;
  $('open-site').classList.toggle('fresh', a.site > (seenSite[a.id] || 0));
  $('stop').hidden = a.status === 'idle';
  $('site').querySelector('h2').textContent = nameOf(a);
  document.title = `${nameOf(a)} · Fleet`;
}

// ---- the agent's page ----
let shownSite = '';
function renderSite(force) {
  const a = agents.get(current);
  if (!siteOpen || !a) { shownSite = ''; $('frame').innerHTML = ''; return; }
  if (!a.site) { shownSite = ''; $('frame').innerHTML = '<div class="empty"><p>This agent has no page right now. Ask it to make one.</p></div>'; return; }
  const key = `${a.id}:${a.site}`;
  if (key === shownSite && !force) return;
  shownSite = key;
  const f = document.createElement('iframe');
  f.title = `${nameOf(a)} page`;
  f.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals');
  f.src = `/site/${a.id}/?v=${a.site}`;
  // Stay invisible until the page has painted, so there's no white flash while it loads.
  f.style.opacity = '0';
  const show = () => { f.style.opacity = ''; };
  f.addEventListener('load', show, { once: true });
  setTimeout(show, 4000);
  $('frame').replaceChildren(f);
  seenSite[a.id] = a.site;
  localStorage.setItem('fleet.seenSite', JSON.stringify(seenSite));
}

// ---- navigation: #/<id> and #/<id>/page ----
let opening = 0;
const route = attempt(async () => {
  const [, id, sub] = location.hash.split('/');
  const changed = (id || null) !== current;
  if (changed) {
    if (current) { drafts[current] = input.value; }
    current = id || null; messages = []; shots = []; renderShots();
    if (id) { clearSearch(); $('search').blur(); } // opening a chat ends the search
    input.value = drafts[current] || ''; box.innerHTML = '';
  }
  siteOpen = !!id && sub === 'page';
  app.dataset.view = !id ? 'list' : siteOpen ? 'site' : 'thread';
  document.title = 'Fleet';
  layout();
  renderList(); renderHeader(); renderSite(); grow();
  if (changed && id) await loadThread();
});
async function loadThread() {
  const id = current, n = ++opening;
  let data;
  try { data = await call('GET', `/agents/${id}`); } catch (e) {
    if (e.status === 404 && current === id) up('#/');
    throw e;
  }
  if (n !== opening || current !== id) return;
  messages = data.messages; delete data.messages;
  agents.set(id, data);
  renderThread(); renderHeader(); renderSite(); renderList();
  jump();
  markRead();
}
function markRead() {
  const a = agents.get(current);
  if (a && a.unread && !document.hidden) call('POST', `/agents/${a.id}/read`).catch(() => {});
}
const go = (hash) => { location.hash = hash; };
// Every history entry remembers the one below it (state.from), so closing a screen can step back to it
// instead of stacking another copy, which the edge swipe would then walk back through.
const at = (hash) => (hash.length < 2 ? '#/' : hash);
let leavingTo = null, leavingTimer;
function up(hash) {
  if (leavingTo || at(location.hash) === hash) return;
  if (history.state?.from !== hash) { history.replaceState(history.state, '', hash); route(); return; }
  leavingTo = hash;
  shownSite = ''; $('frame').innerHTML = '';
  // Links followed inside an agent's page add entries of their own, so one step may not be enough.
  let tries = 0;
  const step = () => {
    if (++tries > 20) { leavingTo = null; history.replaceState(history.state, '', hash); route(); return; }
    history.back(); leavingTimer = setTimeout(step, 300);
  };
  step();
}
$('back').onclick = () => up('#/');
$('open-site').onclick = () => go(`#/${current}/page`);
$('close-site').onclick = () => up(`#/${current}`);
$('reload-site').onclick = () => renderSite(true);
window.addEventListener('hashchange', (e) => {
  clearTimeout(leavingTimer); leavingTo = null;
  if (!history.state) history.replaceState({ from: at(new URL(e.oldURL).hash) }, ''); // a new entry, not a step back or forward
  route();
});
if (!history.state) history.replaceState({ from: null }, '');

const newAgent = attempt(async () => {
  const blank = [...agents.values()].find((a) => !a.preview && !a.name && a.status === 'idle');
  const a = blank || await call('POST', '/agents');
  agents.set(a.id, a);
  go(`#/${a.id}`);
  input.focus();
});
$('new').onclick = newAgent;

// ---- composer ----
function grow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  $('send').disabled = !input.value.trim() && !shots.length;
}
input.addEventListener('input', grow);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover: hover)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
});
let sending = false;
$('composer').onsubmit = attempt(async (e) => {
  e.preventDefault();
  const text = input.value.trim(), images = shots, id = current;
  if (sending || !id || (!text && !images.length)) return;
  sending = true;
  input.value = ''; shots = []; renderShots(); grow();
  try { await call('POST', `/agents/${id}/messages`, { text, images }); } catch (err) {
    if (current === id && !input.value) { input.value = text; shots = images; renderShots(); grow(); } else drafts[id] = text;
    throw err;
  } finally { sending = false; }
});
$('stop').onclick = attempt(() => call('POST', `/agents/${current}/stop`));
$('attach').onclick = () => $('file').click();
const addImages = attempt(async (files) => {
  for (const f of files) {
    if (shots.length >= 8) { toast('Up to 8 photos at a time.'); break; }
    shots.push(await shrink(f)); renderShots(); grow();
  }
});
$('file').onchange = () => { const files = [...$('file').files]; $('file').value = ''; addImages(files); };
const imagesIn = (dt) => [...(dt ? dt.files : [])].filter((f) => f.type.startsWith('image/'));
// Pasting a screenshot or copied picture into the message box attaches it; pasted text still goes in as text.
input.addEventListener('paste', (e) => { const files = imagesIn(e.clipboardData); if (files.length) { e.preventDefault(); addImages(files); } });
// Dropping pictures onto the message bar attaches them too.
$('composer').addEventListener('dragover', (e) => { if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) e.preventDefault(); });
$('composer').addEventListener('drop', (e) => { const files = imagesIn(e.dataTransfer); if (files.length) { e.preventDefault(); addImages(files); } });
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url;
    await img.decode().catch(() => { throw new Error('That image could not be read.'); });
    const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } finally { URL.revokeObjectURL(url); }
}
function renderShots() {
  $('shots').innerHTML = shots.map((s, i) => `<button type="button" data-i="${i}" aria-label="Remove photo"><img src="${s}" alt=""></button>`).join('');
}
$('shots').onclick = (e) => { const b = e.target.closest('button'); if (b) { shots.splice(+b.dataset.i, 1); renderShots(); grow(); } };

// ---- details ----
const CONNECTION = { connected: 'Connected', set: 'Set up', failed: 'Not connecting', 'needs-auth': 'Needs sign-in', pending: 'Starting', new: 'Loads on the next message', disabled: 'Off' };
const every = (s) => (s < 90 ? `${s} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`);
let details = null, confirming = false;
$('who').onclick = () => {
  const a = agents.get(current); if (!a) return;
  details = a.id; confirming = false;
  $('d-name').value = a.name; renderInstructions(a.instructions);
  look = lookOf(a.id, a.look); renderLook();
  $('d-model').innerHTML = (a.models || []).map((m) => `<option value="${esc(m.id)}"${m.id === a.model ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
  $('d-connections').innerHTML = (a.connections.map((c) => `<p class="conn ${esc(c.status)}"><b>${esc(c.name)}</b><span>${esc(CONNECTION[c.status] || c.status)}</span></p>`).join(''))
    || `<p>${a.connectionProblem ? 'The connection settings have a mistake in them. Ask the agent to fix it.' : 'None yet. Ask the agent to connect something and it will set it up.'}</p>`;
  $('d-refresh-title').hidden = $('d-refresh').hidden = !a.refresh;
  if (a.refresh) $('d-refresh').textContent = `Runs every ${every(a.refresh.every)}${a.refresh.at ? `, last at ${when(a.refresh.at)}` : ''}.${a.refresh.ok ? '' : ' The last run failed. Ask the agent to look into it.'}`;
  $('delete').textContent = 'Delete agent';
  dropping = null; renderRoutines();
  $('details').showModal();
};
// Standing instructions: one line each, stored joined by newlines.
const lines = (t) => (t || '').split('\n').map((l) => l.trim()).filter(Boolean);
const instructionRow = (v = '') => `<div class="instruction"><input maxlength="500" placeholder="Something it should always keep in mind" autocomplete="off" value="${esc(v)}"><button type="button" class="icon" aria-label="Remove">×</button></div>`;
function renderInstructions(text) { $('d-instructions').innerHTML = lines(text).map(instructionRow).join(''); }
const readInstructions = () => [...$('d-instructions').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean).join('\n');
function addInstruction(after) {
  const row = document.createElement('div'); row.innerHTML = instructionRow();
  const el = row.firstChild;
  if (after) after.after(el); else $('d-instructions').append(el);
  el.querySelector('input').focus();
}
$('d-add-instruction').onclick = () => addInstruction();
$('d-instructions').onclick = (e) => { const b = e.target.closest('button'); if (b) b.parentElement.remove(); };
$('d-instructions').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault(); // Enter starts a new line instead of closing the sheet
  if (e.target.value.trim()) addInstruction(e.target.parentElement);
};
// Look: shape and color of the agent's blob.
let look = null;
function renderLook() {
  const a = agents.get(details); if (!a) return;
  $('d-shapes').innerHTML = Array.from({ length: SHAPE_COUNT }, (_, i) =>
    `<button type="button" class="pick${i === look.shape ? ' on' : ''}" data-shape="${i}" aria-label="Shape ${i + 1}" aria-pressed="${i === look.shape}">${flag(a.id, false, { shape: i, color: look.color })}</button>`).join('');
  $('d-colors').innerHTML = COLOR_LIST.map((c, i) =>
    `<button type="button" class="swatch${i === look.color ? ' on' : ''}" data-color="${i}" style="--c:${c}" aria-label="Color ${i + 1}" aria-pressed="${i === look.color}"></button>`).join('');
}
$('d-shapes').onclick = (e) => { const b = e.target.closest('[data-shape]'); if (b) { look.shape = +b.dataset.shape; renderLook(); } };
$('d-colors').onclick = (e) => { const b = e.target.closest('[data-color]'); if (b) { look.color = +b.dataset.color; renderLook(); } };
let dropping = null;
function renderRoutines() {
  const a = agents.get(details); if (!a) return;
  const { list, problem } = a.routines || { list: [] }; // missing until the server has restarted
  $('d-routines').innerHTML = list.map((r) => `<div class="login"><span><b>${esc(r.title)}</b><small>${esc(r.when)}${r.when === 'Once' ? `, ${moment(r.next)}` : `<br>Next ${moment(r.next)}`}</small></span><button type="button" class="text danger" data-routine="${esc(r.id)}">${dropping === r.id ? 'Tap to confirm' : 'Remove'}</button></div>`).join('')
    + (problem ? '<p class="error">A routine has a mistake in it and won’t run. Ask the agent to fix it.</p>' : list.length ? '' : '<p>None yet. Ask the agent to do something at a certain time or on a schedule.</p>');
}
$('d-routines').onclick = attempt(async (e) => {
  const b = e.target.closest('[data-routine]'); if (!b) return;
  if (dropping !== b.dataset.routine) { dropping = b.dataset.routine; renderRoutines(); return; }
  dropping = null;
  const a = await call('DELETE', `/agents/${details}/routines/${b.dataset.routine}`);
  agents.set(a.id, a); renderRoutines();
});
$('details').onclick = (e) => { if (e.target === $('details')) $('details').close(); };
$('details').onclose = attempt(async () => {
  const a = agents.get(details); if (!a) return;
  const name = $('d-name').value.trim(), instructions = readInstructions(), model = $('d-model').value || a.model;
  const was = lookOf(a.id, a.look), lookChanged = look && (look.shape !== was.shape || look.color !== was.color);
  if (name !== a.name || instructions !== a.instructions || model !== a.model || lookChanged) {
    const saved = await call('PATCH', `/agents/${a.id}`, { name, instructions, model, ...(lookChanged ? { look } : {}) });
    if (saved?.id) { agents.set(saved.id, { ...a, ...saved }); renderList(); renderHeader(); }
  }
});
$('delete').onclick = attempt(async () => {
  if (!confirming) { confirming = true; $('delete').textContent = 'Tap again to delete this chat, its page and its logins'; return; }
  const id = details;
  await call('DELETE', `/agents/${id}`);
  details = null; agents.delete(id); $('details').close(); if (current === id) up('#/'); renderList();
});

// ---- settings ----
$('open-settings').onclick = () => $('settings').showModal();
$('settings').onclick = (e) => { if (e.target === $('settings')) $('settings').close(); };

// ---- vault ----
let logins = [], removing = null, asked = null, loginFor = null;
const loginRow = (l) => {
  const sub = l.username || '';
  return `<div class="login"><span><b>${esc(l.sites.join(', '))}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span><button type="button" class="text danger" data-login="${esc(l.id)}">${removing === l.id ? 'Tap to confirm' : 'Remove'}</button></div>`;
};
function renderLogins() {
  $('v-logins').innerHTML = logins.map(loginRow).join('') || '<p>No logins saved yet.</p>';
}
const loadLogins = attempt(async () => { removing = null; logins = await call('GET', '/logins'); renderLogins(); });
$('v-logins').onclick = attempt(async (e) => {
  const b = e.target.closest('[data-login]'); if (!b) return;
  if (removing !== b.dataset.login) { removing = b.dataset.login; renderLogins(); return; }
  await call('DELETE', `/logins/${b.dataset.login}`);
  await loadLogins();
});
// Every login is for all agents. agent: who asked for it, if anyone. ask: opened from an agent's request, which is answered after saving.
function openLogin(agent, ask) {
  loginFor = agent; asked = ask || null;
  $('login-form').reset(); $('l-error').textContent = ''; hidePassword();
  $('l-site').value = ask ? ask.site : '';
  $('l-reason').textContent = `All your agents can fill this in on the website, but never see the password.${ask && ask.reason ? ` ${nameOf(agents.get(agent))} needs it for: ${ask.reason}` : ''}`;
  $('l-save').textContent = ask ? 'Save and continue' : 'Save';
  $('login').showModal();
  if (ask) $('l-username').focus();
}
function hidePassword() { $('l-password').type = 'password'; $('l-show').textContent = 'Show'; }
$('l-show').onclick = () => { if ($('l-password').type === 'password') { $('l-password').type = 'text'; $('l-show').textContent = 'Hide'; } else hidePassword(); };
$('open-vault').onclick = () => { $('v-logins').innerHTML = ''; $('vault').showModal(); loadLogins(); };
$('vault').onclick = (e) => { if (e.target === $('vault')) $('vault').close(); };
$('v-add-login').onclick = () => openLogin(null);
$('l-cancel').onclick = () => $('login').close();
$('login').onclose = () => { $('login-form').reset(); hidePassword(); };
box.addEventListener('click', (e) => { const b = e.target.closest('.ask button'); if (b) openLogin(current, b.dataset); });
$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  const agent = loginFor, ask = asked;
  $('l-save').disabled = true; $('l-error').textContent = '';
  try {
    const saved = await call('POST', '/logins', { site: $('l-site').value, username: $('l-username').value, password: $('l-password').value });
    $('login').close();
    if ($('vault').open) loadLogins();
    if (ask) attempt(() => call('POST', `/agents/${agent}/messages`, { text: `I saved the login for ${saved.sites.join(', ')} in the vault.` }))();
    else toast('Login saved');
  } catch (err) { $('l-error').textContent = err instanceof TypeError ? 'Can’t reach Fleet. Check your connection.' : err.message; }
  $('l-save').disabled = false;
};

// ---- email ----
let mail = null, leaving = false;
function outcome(m) {
  if (m.ignored) return `Ignored: ${{ sender: 'not forwarded from your address', unverified: 'couldn’t confirm the sender is genuine', large: 'too large' }[m.why] || 'too large, or not confirmed as sent by you'} (${esc(m.from)})`;
  const names = (ids) => ids.map((id) => esc(agents.get(id) ? nameOf(agents.get(id)) : 'A deleted agent')).join(', ');
  return [m.took.length && `Went to ${names(m.took)}`, m.asking && `Asking ${m.asking} ${m.asking === 1 ? 'agent' : 'agents'}…`, m.failed.length && `Couldn’t ask ${names(m.failed)}`].filter(Boolean).join(' · ') || 'Not relevant to any agent';
}
function renderMail(data) {
  mail = data;
  $('open-settings').classList.toggle('bad', !!mail.error);
  $('s-mail').classList.toggle('error', !!mail.error);
  $('s-mail').textContent = mail.error ? 'Needs attention' : mail.connected ? mail.address : 'Not set up yet';
  $('m-setup').hidden = mail.connected; $('m-on').hidden = !mail.connected;
  if (!mail.connected) return;
  $('m-address').textContent = mail.address;
  $('m-status').textContent = mail.error ? `${mail.error}${mail.checkedAt ? ` Last checked ${when(mail.checkedAt)}.` : ''}` : `Checked every minute. Only accepts email sent or auto-forwarded from ${mail.senders.join(', ')}.`;
  $('m-status').classList.toggle('error', !!mail.error);
  $('m-recent').innerHTML = mail.recent.map((m) => `<div class="login"><span><b>${esc(m.subject || 'No subject')}</b><small>${outcome(m)}</small></span><time>${when(m.at)}</time></div>`).join('') || '<p>Nothing forwarded yet.</p>';
  $('m-off').textContent = leaving ? 'Tap again to disconnect' : 'Disconnect';
}
const loadMail = attempt(async () => renderMail(await call('GET', '/mail')));
// ---- notifications ----
// Web Push to this device. While any Fleet screen is in use (visible, focused, touched in the last minute) replies don't notify.
const pushable = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const swReady = pushable ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : Promise.resolve(null);
async function pushSub() { const reg = await swReady; return reg && reg.pushManager.getSubscription(); }
let pushOn = false;
async function showPush(text, error) {
  const el = $('s-push'); el.classList.toggle('error', !!error);
  if (text) { el.textContent = text; return; }
  if (!pushable) { el.textContent = /iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone ? 'Add Fleet to your Home Screen first, then turn them on there' : 'This browser can’t get notifications'; return; }
  if (Notification.permission === 'denied') { el.textContent = 'Blocked for Fleet in this device’s settings'; return; }
  const sub = await pushSub().catch(() => null);
  const on = sub && (await call('POST', '/push/status', { endpoint: sub.endpoint }).catch(() => ({}))).on;
  pushOn = !!on;
  el.textContent = on ? 'On for this device. Tap to turn off' : 'Off for this device. Tap to turn on';
}
$('open-settings').addEventListener('click', () => showPush());
$('open-push').onclick = async () => {
  if (!pushable || Notification.permission === 'denied') return showPush();
  try {
    if (pushOn) {
      const old = await pushSub();
      if (old) { await call('DELETE', '/push', { endpoint: old.endpoint }); await old.unsubscribe(); }
      return showPush();
    }
    // Asked first, straight from the tap: iOS only allows it as a direct response to one.
    if (await Notification.requestPermission() !== 'granted') return showPush();
    showPush('Turning on…');
    const reg = await swReady; if (!reg) return showPush('Couldn’t start notifications on this device', true);
    const old = await reg.pushManager.getSubscription();
    const { key } = await call('GET', '/push/key');
    if (old) await old.unsubscribe();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)) });
    const r = await call('POST', '/push', { subscription: sub.toJSON() });
    showPush(r.sent ? 'On for this device. A test notification is on its way' : 'On, but the test notification didn’t go through', !r.sent);
  } catch (err) { showPush(`Couldn’t turn them on: ${err.message}`, true); }
};
let touchedAt = Date.now(), presenceAt = 0;
const using = () => document.visibilityState === 'visible' && document.hasFocus() && Date.now() - touchedAt < 60000;
function presence() {
  if (!using() || Date.now() - presenceAt < 15000) return;
  presenceAt = Date.now(); call('POST', '/push/presence').catch(() => {});
}
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(ev, () => { touchedAt = Date.now(); presence(); }, { passive: true, capture: true });
addEventListener('focus', () => { touchedAt = Date.now(); presence(); });
setInterval(presence, 15000);

$('open-mail').onclick = async () => { leaving = false; $('m-error').textContent = ''; await loadMail(); if (mail && !$('mail').open) $('mail').showModal(); };
$('m-close').onclick = () => $('mail').close();
$('mail').onclick = (e) => { if (e.target === $('mail')) $('mail').close(); };
$('mail').onclose = () => { $('m-password').value = ''; };
$('m-copy').onclick = async () => {
  // The clipboard API needs https, which Fleet may not have.
  try { await navigator.clipboard.writeText(mail.address); } catch {
    const range = document.createRange(); range.selectNodeContents($('m-address'));
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
    if (!document.execCommand('copy')) return;
    s.removeAllRanges();
  }
  $('m-copy').textContent = 'Copied'; setTimeout(() => { $('m-copy').textContent = 'Copy'; }, 2000);
};
$('m-off').onclick = attempt(async () => {
  if (!leaving) { leaving = true; renderMail(mail); return; }
  leaving = false; renderMail(await call('DELETE', '/mail'));
});
$('mail-form').onsubmit = async (e) => {
  e.preventDefault();
  if (mail && mail.connected) return;
  $('m-save').disabled = true; $('m-save').textContent = 'Connecting…'; $('m-error').textContent = '';
  try {
    renderMail(await call('POST', '/mail', { account: $('m-account').value, password: $('m-password').value, senders: $('m-senders').value }));
    $('m-password').value = '';
  } catch (err) { $('m-error').textContent = err instanceof TypeError ? 'Can’t reach Fleet. Check your connection.' : err.message; }
  $('m-save').disabled = false; $('m-save').textContent = 'Connect';
};

// ---- live updates ----
const refresh = attempt(async () => {
  const all = await call('GET', '/agents');
  agents.clear(); all.forEach((a) => agents.set(a.id, a));
  renderList();
  call('GET', '/mail').then(renderMail).catch(() => {});
  if (current) await loadThread();
});
let source;
function connect() {
  if (source) source.close();
  source = new EventSource('/api/events');
  source.addEventListener('hello', refresh); // also fires on every reconnect
  source.addEventListener('agent', (e) => {
    const a = JSON.parse(e.data); agents.set(a.id, a);
    renderList();
    if (a.id === details && $('details').open) renderRoutines();
    if (a.id === current) { renderHeader(); renderSite(); markRead(); const l = messages[messages.length - 1]; if (l && l.live && !l.parts.length) redraw(l); }
  });
  source.addEventListener('message', (e) => {
    if (!e.data) return;
    const { agent, message } = JSON.parse(e.data);
    if (agent !== current) return;
    const i = messages.findIndex((m) => m.id === message.id);
    if (i >= 0) { messages[i] = message; redraw(message); return; }
    if (!messages.length) box.innerHTML = '';
    messages.push(message); put(message); toEnd();
  });
  source.addEventListener('removed', (e) => {
    const { agent, ids } = JSON.parse(e.data);
    if (agent !== current) return;
    messages = messages.filter((m) => !ids.includes(m.id));
    for (const id of ids) box.querySelector(`[data-id="${id}"]`)?.remove();
  });
  source.addEventListener('delta', (e) => {
    const d = JSON.parse(e.data);
    if (d.agent !== current) return;
    const m = messages.find((x) => x.id === d.id);
    if (!m) return;
    m.parts[d.part] ||= { t: 'text', text: '' };
    m.parts[d.part].text += d.text; redraw(m);
  });
  source.addEventListener('mail', (e) => renderMail(JSON.parse(e.data)));
  source.addEventListener('gone', (e) => { const { id } = JSON.parse(e.data); agents.delete(id); renderList(); if (id === current) up('#/'); });
  source.onerror = () => { if (source.readyState === EventSource.CLOSED) setTimeout(connect, 3000); };
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });

// Keep the composer above the iOS keyboard.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    const stick = nearEnd();
    const keyboard = window.innerHeight - vv.height > 120;
    document.documentElement.style.setProperty('--h', keyboard ? vv.height + 'px' : '100dvh');
    document.documentElement.classList.toggle('keyboard', keyboard);
    if (keyboard) window.scrollTo(0, 0);
    if (stick) toEnd();
  };
  vv.addEventListener('resize', fit);
}

// ---- desktop pane sizes ----
// Agent list and page widths are draggable; the chat takes the rest. A list dragged (or squeezed) small turns slim: icon + name.
const LIST_MIN = 200, SLIM = 92, THREAD_MIN = 340, SITE_MIN = 300;
let listW = +localStorage.getItem('fleet.listW') || 320, siteW = +localStorage.getItem('fleet.siteW') || 0;
function sizes() {
  const W = innerWidth, siteOn = app.dataset.view === 'site';
  let list = listW < LIST_MIN ? SLIM : listW;
  let site = siteOn ? (siteW || Math.round((W - list - 2) * 0.535)) : 0;
  const room = () => W - list - site - THREAD_MIN - 2;
  if (siteOn && room() < 0) site = Math.max(SITE_MIN, site + room());
  if (room() < 0 && list > LIST_MIN) list = Math.max(LIST_MIN, list + room());
  if (room() < 0) list = SLIM;
  if (siteOn && room() < 0) site = Math.max(240, site + room());
  return { W, list, site };
}
function layout() {
  if (innerWidth < 820) { app.classList.remove('slim'); return; }
  const { list, site } = sizes();
  app.style.setProperty('--list-w', list + 'px');
  if (site) app.style.setProperty('--site-w', site + 'px');
  app.classList.toggle('slim', list <= SLIM);
}
addEventListener('resize', layout);
function dragger(el, move, reset) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    app.classList.add('dragging'); el.classList.add('active');
    const onMove = (ev) => { move(ev.clientX); layout(); };
    const done = () => {
      el.removeEventListener('pointermove', onMove); el.removeEventListener('pointerup', done); el.removeEventListener('pointercancel', done);
      app.classList.remove('dragging'); el.classList.remove('active');
      localStorage.setItem('fleet.listW', listW); localStorage.setItem('fleet.siteW', siteW);
    };
    el.addEventListener('pointermove', onMove); el.addEventListener('pointerup', done); el.addEventListener('pointercancel', done);
  });
  el.addEventListener('dblclick', () => { reset(); layout(); localStorage.setItem('fleet.listW', listW); localStorage.setItem('fleet.siteW', siteW); });
}
dragger($('split-list'), (x) => {
  const { W, site } = sizes();
  listW = x < 150 ? SLIM : Math.min(Math.max(LIST_MIN, x), Math.max(LIST_MIN, W - site - THREAD_MIN - 2));
}, () => { listW = 320; });
dragger($('split-site'), (x) => {
  const { W, list } = sizes();
  siteW = Math.round(Math.min(Math.max(SITE_MIN, W - x), Math.max(SITE_MIN, W - list - THREAD_MIN - 2)));
}, () => { siteW = 0; });

route();
connect();
