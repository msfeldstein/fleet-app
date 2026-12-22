// Web Push, no dependencies: VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291).
// Devices that turned notifications on are in DATA/push.json. A reply only notifies when no Fleet screen is in use
// (see seen(): open pages report while visible, focused and recently touched).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./store');

const FILE = path.join(store.DATA, 'push.json');
const ACTIVE_MS = 45 * 1000;
const b64 = (buf) => Buffer.from(buf).toString('base64url');

let state = store.readJson(FILE, null);
if (!state || !state.vapid) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  state = { vapid: privateKey.export({ format: 'jwk' }), subs: [] };
  save();
}
function save() { fs.mkdirSync(store.DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(state, null, 1), { mode: 0o600 }); }
const privateKey = crypto.createPrivateKey({ key: state.vapid, format: 'jwk' });
const publicKey = b64(Buffer.concat([Buffer.from([4]), Buffer.from(state.vapid.x, 'base64url'), Buffer.from(state.vapid.y, 'base64url')]));

let lastSeen = 0;
function seen() { lastSeen = Date.now(); }

function subscribe(sub, origin) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    throw Object.assign(new Error('That subscription could not be read.'), { code: 400, plain: true });
  }
  state.subs = state.subs.filter((s) => s.endpoint !== sub.endpoint);
  state.subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, origin, at: Date.now() });
  save();
}
function unsubscribe(endpoint) { state.subs = state.subs.filter((s) => s.endpoint !== endpoint); save(); }
const has = (endpoint) => state.subs.some((s) => s.endpoint === endpoint);

function vapidHeader(endpoint, origin) {
  const head = b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const sub = /^https:\/\//.test(origin || '') ? origin : 'https://fleet.invalid';
  const body = b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64(sig)}, k=${publicKey}`;
}
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
function encrypt(sub, text) {
  const uaPublic = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(), secret = ecdh.computeSecret(uaPublic);
  const ikm = hmac(hmac(auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const salt = crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, data]);
}
async function sendTo(sub, payload) {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: vapidHeader(sub.endpoint, sub.origin), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    body: encrypt(sub, JSON.stringify(payload)), signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404 || res.status === 410) unsubscribe(sub.endpoint); // the device turned it off or was reset
  else if (!res.ok) console.error('push failed', res.status, (await res.text().catch(() => '')).slice(0, 200));
  return res.ok;
}
async function send(payload, { force = false, endpoint } = {}) {
  if (!force && Date.now() - lastSeen < ACTIVE_MS) return 0;
  const subs = endpoint ? state.subs.filter((s) => s.endpoint === endpoint) : state.subs;
  const ok = await Promise.all(subs.map((s) => sendTo(s, payload).catch((e) => { console.error('push failed', e.message); return false; })));
  return ok.filter(Boolean).length;
}

// Called when an agent finishes a turn worth notifying the user about.
function reply(a, msg) {
  const text = (msg.parts.filter((p) => p.t === 'text').pop() || {}).text || '';
  const login = msg.parts.find((p) => p.t === 'login');
  const body = msg.error ? `Hit a problem: ${msg.error}` : login ? `Needs a login for ${login.site || 'a website'}` : text.replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim();
  if (!body) return;
  send({ title: a.meta.name || 'New agent', body: body.slice(0, 180), url: `/#/${a.id}`, tag: a.id }).catch(() => {});
}

module.exports = { publicKey, seen, subscribe, unsubscribe, has, send, reply };
