// Montse's Flow · mensajero de avisos (Web Push) — Cloudflare Worker + Durable Object (SQLite).
// Cada aviso se programa con una alarma exacta del Durable Object: no hay cron ni servidor que mantener.
import { DurableObject } from 'cloudflare:workers';

const enc = new TextEncoder();
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const cat = (...a) => { const n = a.reduce((t, x) => t + x.length, 0), o = new Uint8Array(n); let p = 0; a.forEach((x) => { o.set(x, p); p += x.length; }); return o; };
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
const okEndpoint = (e, env) => {
  try { const u = new URL(e); if (env.DEV_ALLOW) return true; return u.protocol === 'https:' && PUSH_HOSTS.some((r) => r.test(u.hostname)); } catch { return false; }
};
const okOrigin = (o) => o === 'https://mondeleonlic-hub.github.io' || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': okOrigin(origin) ? origin : 'null',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method === 'POST' && !okOrigin(origin)) return new Response('forbidden', { status: 403, headers: cors });
    const stub = env.HUB.get(env.HUB.idFromName('main'));
    const r = await stub.fetch(req);
    const h = new Headers(r.headers);
    Object.entries(cors).forEach(([k, v]) => h.set(k, v));
    return new Response(r.body, { status: r.status, headers: h });
  },
};

// ---------- Web Push (VAPID + aes128gcm, RFC 8291 / 8292) ----------
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encryptPayload(sub, text, fixed) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = fixed?.eph || (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']));
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = fixed?.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function vapidHeader(jwk, pub, aud) {
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://mondeleonlic-hub.github.io/montsesflow/' })));
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body)));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${pub}`;
}

// ---------- Durable Object ----------
export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs(sid TEXT PRIMARY KEY, sub TEXT, at INTEGER, space TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rem(space TEXT, id TEXT, fire INTEGER, orig INTEGER, title TEXT, body TEXT, url TEXT)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS rem_fire ON rem(fire)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)`);
  }
  async keys() {
    const r = this.sql.exec(`SELECT v FROM kv WHERE k='vapid'`).toArray()[0];
    if (r) return JSON.parse(r.v);
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const v = { pub, jwk };
    this.sql.exec(`INSERT INTO kv VALUES('vapid', ?)`, JSON.stringify(v));
    return v;
  }
  async push(sub, data) {
    const { pub, jwk } = await this.keys();
    const body = await encryptPayload(sub, JSON.stringify(data));
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidHeader(jwk, pub, new URL(sub.endpoint).origin),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '3600',
        Urgency: 'high',
      },
      body,
    });
    return res.status;
  }
  async arm() {
    const m = this.sql.exec(`SELECT MIN(fire) AS f FROM rem`).one().f;
    if (m != null) await this.ctx.storage.setAlarm(Math.max(m, Date.now() + 200));
    else await this.ctx.storage.deleteAlarm();
  }
  dropSub(sid) {
    const sp = (this.sql.exec(`SELECT space FROM subs WHERE sid=?`, sid).toArray()[0] || {}).space;
    this.sql.exec(`DELETE FROM subs WHERE sid=?`, sid);
    if (sp && !this.sql.exec(`SELECT 1 FROM subs WHERE space=?`, sp).toArray().length) this.sql.exec(`DELETE FROM rem WHERE space=?`, sp);
  }
  async alarm() {
    const now = Date.now();
    const due = this.sql.exec(`SELECT rowid AS rid, * FROM rem WHERE fire<=? ORDER BY fire`, now + 500).toArray();
    for (const r of due) {
      this.sql.exec(`DELETE FROM rem WHERE rowid=?`, r.rid);
      if (now - r.orig > 30 * 60000) continue;
      const targets = this.sql.exec(`SELECT sid, sub FROM subs WHERE space=?`, r.space).toArray();
      let retry = false;
      for (const s of targets) {
        let st = 0;
        try { st = await this.push(JSON.parse(s.sub), { title: r.title, body: r.body, url: r.url, tag: r.id + ':' + r.orig }); } catch (e) { st = 599; }
        if (st === 404 || st === 410) this.dropSub(s.sid);
        else if (st >= 500 || st === 429) retry = true;
      }
      if (retry && now - r.orig < 5 * 60000)
        this.sql.exec(`INSERT INTO rem VALUES(?,?,?,?,?,?,?)`, r.space, r.id, now + 20000, r.orig, r.title, r.body, r.url);
    }
    await this.arm();
  }
  async fetch(req) {
    const url = new URL(req.url), json = (o, s = 200) => Response.json(o, { status: s });
    if (req.method === 'GET' && url.pathname === '/vapid') return json({ key: (await this.keys()).pub });
    if (req.method === 'GET') return json({ ok: true, app: 'montsesflow-push' });
    let b; try { b = await req.json(); } catch { return json({ error: 'json' }, 400); }
    if (url.pathname === '/sub') {
      const sub = b.sub;
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth || !okEndpoint(sub.endpoint, this.env)) return json({ error: 'sub' }, 400);
      const sid = hex(await crypto.subtle.digest('SHA-256', enc.encode(sub.endpoint)));
      const n = this.sql.exec(`SELECT COUNT(*) AS n FROM subs`).one().n;
      const has = this.sql.exec(`SELECT 1 FROM subs WHERE sid=?`, sid).toArray().length;
      if (!has && n >= 30) return json({ error: 'full' }, 429);
      const space = /^[a-f0-9]{16,128}$/.test(String(b.space || '')) ? String(b.space) : sid;
      this.sql.exec(`INSERT OR REPLACE INTO subs VALUES(?,?,?,?)`, sid, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }), Date.now(), space);
      return json({ sid, space });
    }
    if (url.pathname === '/test') {
      const sid = String(b.sid || '');
      const s = this.sql.exec(`SELECT sub FROM subs WHERE sid=?`, sid).toArray()[0];
      if (!s) return json({ error: 'sid' }, 404);
      const st = await this.push(JSON.parse(s.sub), { title: 'Montse’s Flow', body: 'Así te van a llegar tus avisos.', tag: 'test:' + Date.now() });
      if (st === 404 || st === 410) this.dropSub(sid);
      return json({ status: st });
    }
    const sid = String(b.space || b.sid || '');
    if (!this.sql.exec(`SELECT 1 FROM subs WHERE space=?`, sid).toArray().length) return json({ error: 'sid' }, 404);
    if (url.pathname === '/set') {
      const id = String(b.id || '').slice(0, 64);
      if (!id || !Array.isArray(b.items)) return json({ error: 'bad' }, 400);
      this.sql.exec(`DELETE FROM rem WHERE space=? AND id=?`, sid, id);
      const total = this.sql.exec(`SELECT COUNT(*) AS n FROM rem WHERE space=?`, sid).one().n;
      const now = Date.now(); let added = 0;
      for (const it of b.items.slice(0, 4)) {
        const at = Number(it.at);
        if (!at || at < now - 60000 || at > now + 400 * 86400000 || total + added >= 400) continue;
        this.sql.exec(`INSERT INTO rem VALUES(?,?,?,?,?,?,?)`, sid, id, at, at, String(it.title || '').slice(0, 120), String(it.body || '').slice(0, 200), String(it.url || '').slice(0, 200));
        added++;
      }
      await this.arm();
      return json({ ok: true, added });
    }
    if (url.pathname === '/del') {
      this.sql.exec(`DELETE FROM rem WHERE space=? AND id=?`, sid, String(b.id || ''));
      await this.arm();
      return json({ ok: true });
    }
    if (url.pathname === '/status') {
      return json({ pending: this.sql.exec(`SELECT COUNT(*) AS n FROM rem WHERE space=?`, sid).one().n });
    }
    return json({ error: 'nf' }, 404);
  }
}
