// 中身の版（index.js 以外の .js）: 8d8eb2ed352bbc04
// スタート展示解析の置き場（discovery-tenji。Cloudflare Workers + Durable Object の SQLite。2026/12/05）
// パソコン（スタート展示解析\tenji_auto.py）が、管理パスワードで暗号化したファイルを PUT /up/<名前> で置く。
// 管理ページの下のページ（admin-…/tenji/）が GET /f/<名前> で読み、ブラウザの中で復号する。ここでは中身を読めない。
// 名前は「YYYYMMDD_…」。KEEP_DAYS 日より前の日付のものは、置かれるたびに消す。
// 置く係の確かめ：ヘッダー X-Tenji-Token の SHA-256 が TOKEN_HASH と同じとき。
import { clean, sendOne, runDue, MAX_WAIT, KEEP_MS } from './dq.js';
const VERSION = 'tenji-2';
const CHUNK = 1024 * 1024;          // SQLite の1行は 2MB まで。1MB ずつに分けて入れる
const MAX_BODY = 60 * 1024 * 1024;  // 1ファイルの上限
const NAME_RE = /^(\d{8})_[A-Za-z0-9_.-]{1,80}$/;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function out(body, status = 200, headers = {}) {
  const h = { ...CORS, ...headers };
  if (typeof body !== 'string' && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array) && !(body instanceof ReadableStream)) {
    body = JSON.stringify(body); h['Content-Type'] = 'application/json; charset=utf-8';
  }
  return new Response(body, { status, headers: h });
}

async function sha256hex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function jstDay(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

const VENUE = '01kiryu 02toda 03edogawa 04heiwajima 05tamagawa 06hamanako 07gamagori 08tokoname 09tsu 10mikuni 11biwako 12suminoe 13amagasaki 14naruto 15marugame 16kojima 17miyajima 18tokuyama 19shimonoseki 20wakamatsu 21ashiya 22fukuoka 23karatsu 24omura'.split(' ');
const PH = { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://front.player.boatrace-cdn.jp/', 'Origin': 'https://front.player.boatrace-cdn.jp' };

// 映像を取る道すじ（setting.json → 映像の情報 → 一覧 → 区間・鍵）を順にたどって、それぞれの返事だけを返す（中身は返さない）
async function probe(q) {
  const date = q.get('date') || jstDay(Date.now()), jo = parseInt(q.get('jo') || '20', 10), rno = parseInt(q.get('rno') || '1', 10);
  const steps = [];
  async function get(label, u, text = true) {
    const t = Date.now();
    try {
      const r = await fetch(u, { headers: PH });
      const b = text ? await r.text() : new Uint8Array(await r.arrayBuffer());
      steps.push({ label, status: r.status, bytes: b.length, ms: Date.now() - t });
      return r.ok ? b : null;
    } catch (e) { steps.push({ label, error: String(e), ms: Date.now() - t }); return null; }
  }
  const s = await get('setting', `https://front.player.boatrace-cdn.jp/setting/vod/${date}/${VENUE[jo - 1]}/exhibition/setting.json?t=${Date.now()}`);
  const race = s ? (JSON.parse(s).races || {})[String(rno).padStart(2, '0')] : null;
  if (!race || !race.ref_id) return { date, jo, rno, steps, note: 'このレースの展示の映像がまだない' };
  const m = await get('media', `https://playback.api.streaks.jp/v1/projects/cp-boatrace-prod/medias/ref:${race.ref_id}`);
  if (!m) return { date, jo, rno, steps };
  const master = await get('master', JSON.parse(m).sources[0].src);
  if (!master) return { date, jo, rno, steps };
  const urls = [...master.matchAll(/RESOLUTION=\d+x(\d+)[^\n]*\n(https:\/\/[^\n]+)/g)].map(x => [parseInt(x[1], 10), x[2]]).sort((a, b) => b[0] - a[0]);
  if (!urls.length) return { date, jo, rno, steps, note: '一覧の形が違う' };
  const pl = await get('playlist_' + urls[0][0] + 'p', urls[0][1]);
  if (!pl) return { date, jo, rno, steps };
  const base = urls[0][1].replace(/[^/]*$/, '');
  const key = /#EXT-X-KEY:[^\n]*URI="([^"]+)"/.exec(pl);
  if (key) await get('key', new URL(key[1], base).href, false);
  const seg = pl.split('\n').find(l => l && !l.startsWith('#'));
  if (seg) await get('segment', new URL(seg, base).href, false);
  await get('beforeinfo', `https://www.boatrace.jp/owpc/pc/race/beforeinfo?rno=${rno}&jcd=${String(jo).padStart(2, '0')}&hd=${date}`);
  return { date, jo, rno, steps };
}

// Discord の予約送信（dq.js。2026/12/18）。管理ページ（discovery-kyotei.com）からだけ。合言葉 X-Dct-Token
const DQ_CORS = {
  'Access-Control-Allow-Origin': 'https://discovery-kyotei.com',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Dct-Token',
  'Access-Control-Max-Age': '600',
  'Cache-Control': 'no-store',
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.startsWith('/dq/')) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: DQ_CORS });
      const tok = req.headers.get('X-Dct-Token') || '';
      if (!tok || !env.DCT_HASH || (await sha256hex(tok)) !== env.DCT_HASH) return new Response('{"error":"forbidden"}', { status: 403, headers: { ...DQ_CORS, 'Content-Type': 'application/json' } });
      const r = await env.STORE.get(env.STORE.idFromName('main')).fetch(req);
      return new Response(r.body, { status: r.status, headers: { ...DQ_CORS, 'Content-Type': 'application/json; charset=utf-8' } });
    }
    if (req.method === 'OPTIONS') return out('', 204);
    if (path === '/version') return out({ version: String(env.VERSION || VERSION) });
    const stub = env.STORE.get(env.STORE.idFromName('main'));
    if (path.startsWith('/up/') && req.method === 'PUT') {
      const tok = req.headers.get('X-Tenji-Token') || '';
      if (!tok || !env.TOKEN_HASH || (await sha256hex(tok)) !== env.TOKEN_HASH) return out({ error: 'forbidden' }, 403);
      return stub.fetch(req);
    }
    if (path.startsWith('/f/') && req.method === 'GET') return stub.fetch(req);
    if (path === '/list' && req.method === 'GET') return stub.fetch(req);
    if (path === '/probe' && req.method === 'GET') {   // Cloudflare から展示の映像が取れるかの確かめ（置く係の合言葉が要る）
      const tok = req.headers.get('X-Tenji-Token') || '';
      if (!tok || !env.TOKEN_HASH || (await sha256hex(tok)) !== env.TOKEN_HASH) return out({ error: 'forbidden' }, 403);
      return out(await probe(url.searchParams));
    }
    return out({ error: 'not found' }, 404);
  },
};

export class TenjiStore {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS files (name TEXT, part INTEGER, day TEXT, data BLOB, PRIMARY KEY (name, part))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, day TEXT, size INTEGER, parts INTEGER, at INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS dq (id TEXT PRIMARY KEY, at INTEGER, hook TEXT, body TEXT, title TEXT, dest TEXT, keys TEXT,
      state TEXT, tries INTEGER, res TEXT, done_at INTEGER)`);
  }

  // Discord の予約送信（2026/12/18）
  async dqNext() {
    const r = this.sql.exec(`SELECT MIN(at) AS t FROM dq WHERE state = 'wait'`).toArray()[0];
    if (r && r.t != null) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, r.t));
    else await this.ctx.storage.deleteAlarm();
  }

  async dq(req, path) {
    const now = Date.now();
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
    if (path === '/dq/list' && req.method === 'GET') {
      const rows = this.sql.exec(`SELECT id, at, title, dest, keys, state, res, done_at FROM dq ORDER BY at DESC LIMIT 300`).toArray();
      return J({ now, items: rows.map((r) => ({ ...r, keys: JSON.parse(r.keys || '[]'), res: r.res ? JSON.parse(r.res) : null })) });
    }
    let b;
    try { b = await req.json(); } catch (e) { return J({ error: 'bad json' }, 400); }
    if (path === '/dq/add' && req.method === 'POST') {
      const c = clean(b, now);
      if (c.err) return J({ error: c.err }, 400);
      const n = this.sql.exec(`SELECT COUNT(*) AS n FROM dq WHERE state = 'wait'`).toArray()[0].n;
      if (n >= MAX_WAIT) return J({ error: 'too many' }, 429);
      const id = crypto.randomUUID();
      this.sql.exec(`INSERT INTO dq (id, at, hook, body, title, dest, keys, state, tries, res, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'wait', 0, NULL, NULL)`,
        id, c.at, c.hook, c.body, c.title, c.dest, JSON.stringify(c.keys));
      await this.dqNext();
      return J({ ok: true, id, at: c.at });
    }
    if (path === '/dq/cancel' && req.method === 'POST') {
      const r = this.sql.exec(`UPDATE dq SET state = 'cancel', hook = '', done_at = ? WHERE id = ? AND state = 'wait'`, now, String(b.id || ''));
      await this.dqNext();
      return J({ ok: r.rowsWritten > 0 });
    }
    return J({ error: 'not found' }, 404);
  }

  async alarm() {
    const now = Date.now();
    const rows = this.sql.exec(`SELECT id, hook, body, title, tries FROM dq WHERE state = 'wait' AND at <= ? ORDER BY at LIMIT 20`, now + 2000).toArray();
    const ups = await runDue(rows, now, (x) => sendOne(x.hook, x.body, x.title, fetch));
    for (const u of ups) {
      const ks = Object.keys(u).filter((k) => k !== 'id');
      this.sql.exec(`UPDATE dq SET ${ks.map((k) => k + ' = ?').join(', ')} WHERE id = ?`, ...ks.map((k) => u[k]), u.id);
    }
    this.sql.exec(`DELETE FROM dq WHERE state != 'wait' AND done_at < ?`, now - KEEP_MS);
    await this.dqNext();
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.startsWith('/dq/')) return this.dq(req, path);
    if (path === '/list') {
      const day = url.searchParams.get('day') || jstDay(Date.now());
      const rows = this.sql.exec('SELECT name, size, at FROM meta WHERE day = ? ORDER BY name', day).toArray();
      return out({ day, files: rows });
    }
    const name = decodeURIComponent(path.slice(3).replace(/^\//, ''));
    const m = NAME_RE.exec(name);
    if (!m) return out({ error: 'bad name' }, 400);
    if (req.method === 'PUT') {
      const buf = new Uint8Array(await req.arrayBuffer());
      if (buf.length > MAX_BODY) return out({ error: 'too large' }, 413);
      const parts = Math.max(1, Math.ceil(buf.length / CHUNK));
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM files WHERE name = ?', name);
        for (let i = 0; i < parts; i++) {
          this.sql.exec('INSERT INTO files (name, part, day, data) VALUES (?, ?, ?, ?)', name, i, m[1], buf.slice(i * CHUNK, (i + 1) * CHUNK));
        }
        this.sql.exec('INSERT OR REPLACE INTO meta (name, day, size, parts, at) VALUES (?, ?, ?, ?, ?)', name, m[1], buf.length, parts, Date.now());
        // 古い日付の分を消す
        const keep = Math.max(1, parseInt(this.env.KEEP_DAYS || '2', 10));
        const cut = jstDay(Date.now() - keep * 86400 * 1000);
        this.sql.exec('DELETE FROM files WHERE day < ?', cut);
        this.sql.exec('DELETE FROM meta WHERE day < ?', cut);
      });
      return out({ ok: true, name, size: buf.length });
    }
    const meta = this.sql.exec('SELECT size, parts FROM meta WHERE name = ?', name).toArray()[0];
    if (!meta) return out({ error: 'not found' }, 404, { 'Cache-Control': 'no-store' });
    const all = new Uint8Array(meta.size);
    let off = 0;
    for (const r of this.sql.exec('SELECT data FROM files WHERE name = ? ORDER BY part', name)) {
      const d = new Uint8Array(r.data); all.set(d, off); off += d.length;
    }
    const isIndex = name.endsWith('_index');
    return out(all, 200, { 'Content-Type': 'application/octet-stream',
      'Cache-Control': isIndex ? 'no-store' : 'public, max-age=86400' });
  }
}
