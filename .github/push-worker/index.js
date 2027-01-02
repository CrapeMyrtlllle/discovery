// 中身の版（index.js 以外の .js）: 3499cfb6606c9118
// 通知の Worker（discovery-push。Cloudflare Workers + Durable Object の SQLite）。設計: docs\superpowers\specs\2026-12-04-push-design.md
// アプリで「直接の通知」をオンにした端末の宛先・予約・お気に入りを預かり、1分おきの Cron で時刻の来た予約を Web Push で送る。
// handle(req, env, db, deps) が入口の本体、runCron(env, db, deps) が1分おきの送信（どちらもテストが直接呼ぶ）。
// db は Db の口（store.js の PushStore が SQLite で、testutil.mjs の MemoryDb がメモリで実装）。deps = { fetch, now, daily? }。now() はミリ秒。
// deps.daily(env, db, now) は毎朝のお気に入りの予約（daily.js の runDaily）。予約の保存は /book と同じ storeBook を使う。
// deps.alerts(env, db, now) は直前情報の条件で届く通知の予約（alerts.js の runAlerts。止めるスイッチ ALERTS_ENABLED）。
// deps.mi(env, db, now) は機力指数の通知（会員）の全端末の作り直し（alerts.js の runMi。runCron の最後）。POST /admin/day は PC から機力指数と会員の印を受ける（Bearer ADMIN_TOKEN）。
// deps.onFavs(db, row, now) は /favs のあとの作り直し（daily.js の rebuildFavs）。
// 止めるスイッチ PUSH_ENABLED: "1" は送る。"0" は Cron が送らずに預かったものを全部消す。未設定・ほかの値は送らないだけ（消さない）。
// "0" のあいだ、登録・予約・お気に入りの保存は 503（端末は印を消して ntfy に戻る）。未設定・ほかの値のあいだは 429（一時的な失敗。端末は印を残す）。
// POST /alerts: 条件で届く通知の設定（表 alerts）を保存する。止めるスイッチ ALERTS_ENABLED が "1" でなければ 503 alerts_off。
// deps.onAlerts(db, row, now) は保存のあとの予約の作り直し（Task 4。無ければ何もしない）。予約のキーは <日付>-<英字3>-<R>#ex・#tilt・#mae・#mi（src は 'alert'・'mi'）で、/list には出さない。
// 60日のあいだ使われなかった宛先（/sub・/book・/favs・/list が一度も来ない）は、Cron が予約・お気に入り・送った札と一緒に消す。
// VAPID の秘密鍵は Worker のシークレット VAPID_PRIVATE だけ（ここでは保存も表示もしない）。
import { encryptPayload, vapidHeaders } from './webpush.js';
import { PushStore, BOOK_SRC } from './store.js';
import { cleanSvDay, okScond, cleanScond, okMk, putSvDay, MAX_SV_BODY } from './srfav.js';
export { PushStore };

const VERSION = 'push-1';
export const CRON_PATH = '/__cron';
// 回数の制限（10分の窓）。接続元（IP）ごと・宛先（id）ごと。アプリの1画面で予約をまとめて直しても届かない程度に広めにとる
export const LIMITS = { WINDOW_SEC: 600, IP_MAX: 300, ID_MAX: 200 };
const HIT_KEEP_MS = 3600 * 1000;          // 回数の記録は1時間で消す（窓は10分）
const LATE_MS = 10 * 60 * 1000;           // 送る時刻を10分以上すぎた予約は送らずに消す（端末が寝ていた・Cron が飛んだ）
const PAST_GRACE_MS = 5 * 60 * 1000;      // 予約の時刻が5分以内の過去なら今すぐ扱い（端末の時計の遅れ）。それより前は 400
const FUTURE_MAX_MS = 3 * 86400 * 1000;   // 予約は3日先まで
const MAX_BOOKS_PER_ID = 300;             // 1つの宛先が持てる予約の数
const MAX_SUBS = 5000;                    // 宛先の総数（超えたら新しい登録は 429）
const MAX_BOOKS_TOTAL = 50000;            // 予約の総数（超えたら新しい予約は 429）
export const BATCH_DEFAULT = 400;         // 1回の Cron で送る数（PUSH_BATCH で変えられる）
export const BATCH_CAP = 800;             // PUSH_BATCH の上限（有料プランの外への fetch 1,000 から、毎朝の処理 daily（最大1回）と直前情報 alerts（最大2回）のぶんを残す）
export const PARALLEL = 50;               // 同時に送る数（同じ宛先は同じ組に入れない）
const SEND_TIMEOUT_MS = 5000;             // 1件の送信の時間切れ
const RUN_BUDGET_MS = 40 * 1000;          // 1回の Cron で新しい組を始めてよい時間
export const CRON_STALE_MS = 2 * 60 * 1000; // これより前に始まったまま戻らない Cron は止まったものとみなす
const SENT_MIN_KEEP_MS = 30 * 60 * 1000;  // 送った札を残す最短の時間（ふだんはレースの日の終わりまで）
export const IDLE_MS = 60 * 86400 * 1000; // この長さのあいだ使われなかった宛先（/sub・/book・/favs・/list が来ない）は消す
// 宛先として受ける押し出し先（Chrome・Edge の FCM、Safari、Firefox、Windows）
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];
const MAX_PAYLOAD = 3993;                 // 文面の上限（RFC 8291。webpush.js と同じ）
const SITE = 'https://discovery-kyotei.com';
const ID_RE = /^[0-9a-f]{16}$/;
// 予約のキーはページが ntfy に送っている番号そのまま（ページは変えない）。2つの形がある:
//  ・日付-場コード(英字3)-R（例 20261204-KRT-1）: Boat Board の ntKey・bb_bell.py（カド比較表・2−1検証）・fav_core.js の bbKey（トピック名が共通のとき）
//  ・日付-レースコード（例 20261204-20261204KRT01）: fav_core.js でトピック名が Boat Board と別のとき
// 入口（/book・/cancel・storeBook）で canon（英字の形）にそろえて保存・取り消し・送った札を1つにする。/list は両方の形を返す
const KEY_RE = /^\d{8}-(?:[A-Z]{3}-\d{1,2}|\d{8}[A-Z]{3}\d{2})$/;
export const okKey = (k) => typeof k === 'string' && KEY_RE.test(k);
// Worker の中のキー（1端末・1レース・1行）: レースコードの形で日付が合うものは英字の形に直す。ほかはそのまま
export function canon(k) { return /^\d{8}-\d{8}[A-Z]{3}\d{2}$/.test(k) ? (altKey(k) || k) : k; }
// /list で返すキー: 保存した形と、もう一方の形（どちらの形で予約したページの見直しでも「ある」に見える）
const bothKeys = (k) => { const a = altKey(k); return a ? [k, a] : [k]; };
// 同じレースのもう一方の形のキー（読めなければ null）
export function altKey(k) {
  let m = /^(\d{8})-([A-Z]{3})-(\d{1,2})$/.exec(k);
  if (m) return `${m[1]}-${m[1]}${m[2]}${String(+m[3]).padStart(2, '0')}`;
  m = /^(\d{8})-(\d{8})([A-Z]{3})(\d{2})$/.exec(k);
  if (m && m[1] === m[2]) return `${m[1]}-${m[3]}-${+m[4]}`;
  return null;
}
const FAV_RE = /^\d{4}$/;                 // 登録番号
const MOTOR_RE = /^\d{2}-\d{1,3}$/;       // 場コード2桁-号機（例 01-34）
// お気に入り条件(2026/12/12): [{n: 名前, c: [[艇, 項目, '>='|'<=', 数字], …], fa: ★を付けた時刻(ミリ秒)}]。3つまで・1つに12行まで
const COND_TG = new Set(['1', '2', '3', '4', '5', '6', 'any', 'any46']);
const COND_K = /^[A-Za-z0-9_]{1,20}$/;
export function okCond(cond) {
  if (!Array.isArray(cond) || cond.length > 3) return false;
  return cond.every((s) => s && typeof s === 'object' && typeof s.n === 'string' && s.n.length >= 1 && s.n.length <= 30
    && (s.fa === undefined || (Number.isInteger(s.fa) && s.fa >= 0))
    && Array.isArray(s.c) && s.c.length >= 1 && s.c.length <= 12
    && s.c.every((x) => Array.isArray(x) && x.length === 4 && COND_TG.has(x[0]) && typeof x[1] === 'string' && COND_K.test(x[1])
      && (x[2] === '>=' || x[2] === '<=') && (typeof x[3] === 'string' || typeof x[3] === 'number')
      && String(x[3]).length >= 1 && String(x[3]).length <= 12 && Number.isFinite(+x[3])));
}
const MK_RE = /^[0-9a-f]{64}$/;           // 会員の印（公開しても困らないハッシュ）
const okMi = (x) => typeof x === 'number' && x >= 4 && x <= 6 && Number.isInteger(x * 2);   // 機力指数のしきい値: 4.0〜6.0 の0.5刻み

function parseOrigins(env) {
  return String((env && env.ALLOWED_ORIGINS) || '').split(',').map(s => s.trim()).filter(Boolean);
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', ...(extra || {}) } });
}

// 'on'（"1"）・'off'（"0"）・'hold'（未設定・ほかの値）
function switchOf(env) {
  const v = env && env.PUSH_ENABLED;
  return v === '1' ? 'on' : v === '0' ? 'off' : 'hold';
}
const enabled = (env) => switchOf(env) === 'on';

function okPushHost(ep) {
  let h;
  try { h = new URL(ep).hostname.toLowerCase(); } catch (e) { return false; }
  return PUSH_HOSTS.includes(h) || PUSH_HOST_SUFFIXES.some((x) => h.endsWith(x) && h.length > x.length);
}

// 宛先の id: endpoint の SHA-256 の16進の先頭16桁（同じ endpoint は同じ id）
export async function subId(endpoint) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(endpoint))));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// 購読情報の形を確かめ、要るものだけにして返す。不正なら null
function cleanSub(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const ep = sub.endpoint, k = sub.keys || {};
  if (typeof ep !== 'string' || ep.length > 1000 || !/^https:\/\/[^\s/@]+\//.test(ep) || !okPushHost(ep)) return null;
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string') return null;
  if (!/^[A-Za-z0-9_-]{80,100}={0,2}$/.test(k.p256dh) || !/^[A-Za-z0-9_-]{16,30}={0,2}$/.test(k.auth)) return null;
  return { endpoint: ep, keys: { p256dh: k.p256dh, auth: k.auth } };
}

// 開く URL は同じサイトの道（/ で始まり // でない）か https://discovery-kyotei.com/ の下だけ
function okUrl(u) {
  if (typeof u !== 'string' || u.length === 0 || u.length > 300 || /[\s\\]/.test(u)) return false;
  if (u.startsWith('/')) return !u.startsWith('//');
  return u.startsWith(SITE + '/');
}

// 文は1〜max 字。改行のほかの制御文字は受けない
const okText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(s);

// 予約の文面（題・本文・開く URL）が受けられる形か（/book と毎朝の予約 daily.js で同じ）
export function okBookText(key, title, text, url) {
  if (!okText(title, 100) || !okText(text, 300) || !okUrl(url)) return false;
  return new TextEncoder().encode(JSON.stringify({ title, body: text, url, key })).length <= MAX_PAYLOAD;
}

// 予約を1件保存する（/book と毎朝の予約 daily.js で同じ）。b.src は 'page'（ページの予約。既定）・'daily'（毎朝・お気に入りの予約）・'alert'・'mi'（条件で届く通知。キーは #ex など）。ほかは 'page'。
// キーは canon で英字の形にそろえる（どのページ・毎朝の予約でも、同じレースは1行）。返すのは 'ok'・'sent'・'kept'・'too_many'・'full'。
// 'sent': 送ったばかりの同じレース（二度届かないように受けたことにして保存しない）。
// 'kept': 'daily' のとき、同じレースのページの予約があるので書きかえない。毎朝の予約どうしは上書き（時刻・文面を新しく）。'page' は今の予約を上書き。
// 上限（1宛先 300 件・総数 50,000 件）は新しい key だけに効く（今ある予約の上書きは通す）
export async function storeBook(db, b, nowMs) {
  const src = BOOK_SRC.has(b.src) ? b.src : 'page';
  const key = canon(b.key);
  if (await db.wasSent(b.id, key, nowMs)) return 'sent';
  const cur = await db.getBook(b.id, key);
  if (src === 'daily' && cur && cur.src !== 'daily') return 'kept';
  if (!cur) {
    if ((await db.countBooks(b.id)) >= MAX_BOOKS_PER_ID) return 'too_many';
    if ((await db.countAllBooks()) >= MAX_BOOKS_TOTAL) return 'full';
  }
  await db.putBook({ id: b.id, key, at: b.at, title: b.title, body: b.body, url: b.url, created_at: nowMs, src });
  return 'ok';
}

// お気に入りが変わったら、その端末の今日の毎朝の予約をすぐ作り直す（daily.js の rebuildFavs。store.js が deps.onFavs に入れる）。
// 失敗しても /favs の保存は成功のまま（次の毎朝の処理で作る）
async function favsChanged(deps, db, row, nowMs) {
  if (!deps.onFavs) return;
  try { await deps.onFavs(db, row, nowMs); } catch (e) { console.log('お気に入りの予約の作り直しに失敗しました'); }
}

// 条件の通知が変わったら、その端末の予約を作り直す（Task 4 の deps.onAlerts）。失敗しても /alerts の保存は成功のまま
async function alertsChanged(deps, db, row, nowMs) {
  if (!deps.onAlerts) return;
  try { await deps.onAlerts(db, row, nowMs); } catch (e) { console.log('条件の通知の予約の作り直しに失敗しました'); }
}

// 管理の鍵の比べ方は discord-worker の isAdmin と同じ（SHA-256 にしてから定数時間で比べる）
async function safeEq(a, b) {
  const h = async (x) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(x))));
  const [x, y] = [await h(a), await h(b)];
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
// 展示タイムの通知で端末が選べる秒数（100分の1秒。alerts.ex に入れる。0 はオフ・1 は秒数を選ぶ前のオン＝0.08。2026/12/12）
export const EX_GAPS = [6, 7, 8, 10];
export const C23_GAPS = [3, 5, 7, 10];   // 3コースが2コースより速い差（100分の1秒。2026/12/12）
export const KADO_GAPS = [5, 7, 10];     // カド（4コース）がカド受け（3コース）より速い差
const MI_KEY_RE = /^[A-Z]{3}-\d{1,2}$/;
const MAX_ADMIN_BODY = 400 * 1000;
// POST /admin/day の本文 { date: "YYYYMMDD", mi: {"KRT-1": {"1": 5.0, ...}, ...}, keys: [今月の印, 来月の印] } を確かめて整える。不正なら null
function cleanMiDay(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (typeof b.date !== 'string' || !/^\d{8}$/.test(b.date)) return null;
  if (!b.mi || typeof b.mi !== 'object' || Array.isArray(b.mi)) return null;
  if (!Array.isArray(b.keys) || b.keys.length < 1 || b.keys.length > 4 || !b.keys.every((k) => typeof k === 'string' && MK_RE.test(k))) return null;
  const mi = {};
  for (const [rk, boats] of Object.entries(b.mi)) {
    if (!MI_KEY_RE.test(rk) || !boats || typeof boats !== 'object' || Array.isArray(boats)) return null;
    const o = {};
    for (const [w, v] of Object.entries(boats)) {
      if (!/^[1-6]$/.test(w) || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10) return null;
      o[w] = v;
    }
    mi[rk] = o;
  }
  return { date: b.date, mi, keys: [...new Set(b.keys)] };
}
async function adminDay(req, env, db, deps) {
  const ip = req.headers.get('CF-Connecting-IP') || deps.ip || '';
  if (ip && (await db.hit(`ip:${ip}`, LIMITS.WINDOW_SEC)) > LIMITS.IP_MAX) return json({ error: 'busy' }, 429);
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  const adminTok = env && env.ADMIN_TOKEN ? String(env.ADMIN_TOKEN).trim() : ''; // 画面で貼ったときの前後の改行・空白は無視する
  if (!(adminTok && m && (await safeEq(m[1].trim(), adminTok)))) return json({ error: 'unauthorized' }, 401);
  let body;
  try {
    const t = await req.text();
    if (t.length > MAX_ADMIN_BODY) return json({ error: 'size' }, 400);
    body = JSON.parse(t);
  } catch (e) { return json({ error: 'json' }, 400); }
  const c = cleanMiDay(body);
  if (!c) return json({ error: 'shape' }, 400);
  try {
    // 機力指数は日付ごとに持つ（新しい2日分だけ。夜に明日の分が届いても今日の分は残る）
    const now = deps.now();
    const today = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
    const days = (await db.getMeta('mi_days')) || {};
    const oldKeys = await db.getMeta('mikeys');
    const oldToday = JSON.stringify(days[today] || null);
    days[c.date] = c.mi;
    for (const d of Object.keys(days).sort().slice(0, -2)) delete days[d];
    await db.setMeta('mi_days', days);
    await db.setMeta('mikeys', c.keys);
    // Cron が全端末の #mi を作り直す合図: 今日の分か会員の印が変わったときだけ（明日の分が届いただけでは動かさない）
    if (JSON.stringify(days[today] || null) !== oldToday || JSON.stringify(oldKeys) !== JSON.stringify(c.keys)) await db.setMeta('mi_stamp', String(now));
  } catch (e) { console.log('機力指数の保存に失敗しました'); return json({ error: 'server' }, 500); }
  return json({ ok: true }, 200);
}

// POST /admin/sday: 詳細条件検索の数字(srfav.js の cleanSvDay の形)。会員の数字なので Worker の中だけに置く
async function adminSday(req, env, db, deps) {
  const ip = req.headers.get('CF-Connecting-IP') || deps.ip || '';
  if (ip && (await db.hit(`ip:${ip}`, LIMITS.WINDOW_SEC)) > LIMITS.IP_MAX) return json({ error: 'busy' }, 429);
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  const adminTok = env && env.ADMIN_TOKEN ? String(env.ADMIN_TOKEN).trim() : '';
  if (!(adminTok && m && (await safeEq(m[1].trim(), adminTok)))) return json({ error: 'unauthorized' }, 401);
  let body;
  try {
    const t = await req.text();
    if (t.length > MAX_SV_BODY) return json({ error: 'size' }, 400);
    body = JSON.parse(t);
  } catch (e) { return json({ error: 'json' }, 400); }
  const c = cleanSvDay(body);
  if (!c) return json({ error: 'shape' }, 400);
  try { await putSvDay(db, c, deps.now()); } catch (e) { console.log('詳細条件検索の数字の保存に失敗しました'); return json({ error: 'server' }, 500); }
  return json({ ok: true }, 200);
}

export async function handle(req, env, db, deps) {
  const u = new URL(req.url);
  const path = u.pathname;
  const origin = req.headers.get('Origin') || '';
  const okOrigin = origin !== '' && parseOrigins(env).includes(origin);
  const cors = okOrigin ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  } : { 'Vary': 'Origin' };
  const out = (b, st) => json(b, st, cors);

  if (req.method === 'OPTIONS') {
    return okOrigin ? new Response(null, { status: 204, headers: cors }) : new Response('forbidden', { status: 403 });
  }
  // 版の確認は誰でも（GET・POST）
  // keys は VAPID の公開鍵・秘密鍵が入っているかだけ（値は出さない。入れ方の③のあとに確かめる用）
  if (path === '/version' && (req.method === 'GET' || req.method === 'POST')) return out({ version: String((env && env.VERSION) || VERSION), keys: !!(env && env.VAPID_PUBLIC && env.VAPID_PRIVATE) }, 200);

  // PC から機力指数と会員の印を受ける（管理の鍵 Bearer ADMIN_TOKEN。Origin は見ない・CORS は付けない）
  if (path === '/admin/day' && req.method === 'POST') return adminDay(req, env, db, deps);
  // PC から詳細条件検索の各艇の数字を受ける(2026/12/12。鍵は /admin/day と同じ)
  if (path === '/admin/sday' && req.method === 'POST') return adminSday(req, env, db, deps);

  const ROUTES = ['/sub', '/unsub', '/book', '/cancel', '/list', '/favs', '/alerts'];
  if (!ROUTES.includes(path) || req.method !== 'POST') return out({ error: '見つかりません' }, 404);
  if (!okOrigin) return out({ error: '許可されていないアクセスです' }, 403);

  const nowMs = deps.now();
  // 止めているあいだ: "0" は 503（端末は ntfy に戻る）、未設定・ほかの値は 429（一時的。端末の印は残す）
  const stopped = () => (switchOf(env) === 'off' ? out({ error: 'stopped' }, 503) : out({ error: 'hold' }, 429));
  // 回数の制限（接続元ごと）
  const ip = req.headers.get('CF-Connecting-IP') || deps.ip || '';
  if (ip && (await db.hit(`ip:${ip}`, LIMITS.WINDOW_SEC)) > LIMITS.IP_MAX) return out({ error: 'busy' }, 429);

  let body;
  try { body = JSON.parse(await req.text()); } catch (e) { return out({ error: 'json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return out({ error: 'json' }, 400);

  try {
    if (path === '/sub') {
      if (!enabled(env)) return stopped();
      const sub = cleanSub(body.sub);
      if (!sub) return out({ error: 'sub' }, 400);
      const id = await subId(sub.endpoint);
      if ((await db.hit(`id:${id}`, LIMITS.WINDOW_SEC)) > LIMITS.ID_MAX) return out({ error: 'busy' }, 429);
      const had = !!(await db.getSub(id));
      if (!had && (await db.countSubs()) >= MAX_SUBS) return out({ error: 'full' }, 429);
      await db.putSub(id, sub, nowMs);
      // new: Worker に宛先が無かった（初めて・消えたあと）。端末はお気に入りを預け直す
      return out({ id, new: !had }, 200);
    }

    // ここから先は id が要る
    const id = body.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) return out({ error: 'id' }, 400);
    if ((await db.hit(`id:${id}`, LIMITS.WINDOW_SEC)) > LIMITS.ID_MAX) return out({ error: 'busy' }, 429);

    if (path === '/unsub') {
      await db.delAll(id);
      return out({ ok: true }, 200);
    }
    if (path === '/cancel') {
      if (!okKey(body.key)) return out({ error: 'key' }, 400);
      await db.delBook(id, canon(body.key));   // どちらの形でも同じ1行を消す
      return out({ ok: true }, 200);
    }
    if (path === '/list') {
      // 宛先が無い（410/404 で消えた・使われず消えた・止めて消した）ときは 404。端末は登録し直す（できなければ ntfy に戻る）
      if (!(await db.getSub(id))) return out({ error: 'unknown' }, 404);
      await db.touchSub(id, nowMs);
      return out({ keys: (await db.listKeys(id)).filter((k) => !k.includes('#')).flatMap(bothKeys) }, 200);
    }

    // 保存するもの（止めているあいだは受けない）
    if (!enabled(env)) return stopped();
    // 宛先が無い（消えた・止めて消した）ときは 404。ページは登録からやり直す
    if (!(await db.getSub(id))) return out({ error: 'unknown' }, 404);
    await db.touchSub(id, nowMs);   // 使った時刻（60日使われなければ消す）

    if (path === '/book') {
      const { key, title, body: text, url } = body;
      let at = body.at;
      if (!okKey(key)) return out({ error: 'key' }, 400);
      if (typeof at !== 'number' || !Number.isFinite(at)) return out({ error: 'at' }, 400);
      at = Math.floor(at);
      if (at < nowMs - PAST_GRACE_MS) return out({ error: 'past' }, 400);
      if (at < nowMs) at = nowMs;
      if (at > nowMs + FUTURE_MAX_MS) return out({ error: 'at' }, 400);
      if (!okBookText(key, title, text, url)) return out({ error: 'text' }, 400);
      const st = await storeBook(db, { id, key, at, title, body: text, url, src: 'page' }, nowMs);
      if (st === 'sent') return out({ ok: true, sent: true }, 200);
      if (st === 'too_many') return out({ error: 'too_many' }, 400);
      if (st === 'full') return out({ error: 'full' }, 429);
      return out({ ok: true }, 200);
    }

    if (path === '/alerts') {
      if (env.ALERTS_ENABLED !== '1') return out({ error: 'alerts_off' }, 503);
      const { ex, tilt, mae, mi, mk, lead: al } = body;
      // 展示タイムの秒数（2026/12/12。0.06／0.07／0.08／0.10）。送らない古いページは 0.08
      const ev = body.ev === undefined || body.ev === null ? 8 : Math.round(Number(body.ev) * 100);
      if (typeof ex !== 'boolean' || typeof tilt !== 'boolean' || typeof mae !== 'boolean') return out({ error: 'flag' }, 400);
      if (mi !== null && !okMi(mi)) return out({ error: 'mi' }, 400);
      if (mk !== null && !(typeof mk === 'string' && MK_RE.test(mk))) return out({ error: 'mk' }, 400);
      if (!Number.isInteger(al) || al < 0 || al > 120) return out({ error: 'lead' }, 400);
      if (!EX_GAPS.includes(ev)) return out({ error: 'ev' }, 400);
      // 2026/12/12 インの展示5位以下（inn）・3コースが速い（c23＋cv）・カドが速い（kado＋kv）。送らない古いページはオフ
      const inn = body.inn === true;
      const c23 = body.c23 === true, kado = body.kado === true;
      const cv = body.cv === undefined || body.cv === null ? 5 : Math.round(Number(body.cv) * 100);
      const kv = body.kv === undefined || body.kv === null ? 5 : Math.round(Number(body.kv) * 100);
      if ((body.inn !== undefined && typeof body.inn !== 'boolean') || (body.c23 !== undefined && typeof body.c23 !== 'boolean') || (body.kado !== undefined && typeof body.kado !== 'boolean')) return out({ error: 'flag' }, 400);
      if (!C23_GAPS.includes(cv)) return out({ error: 'cv' }, 400);
      if (!KADO_GAPS.includes(kv)) return out({ error: 'kv' }, 400);
      // 機力指数の通知は会員だけ（Worker の今の会員の印 meta 'mikeys' に無ければ 403。ほかの項目も保存しない）
      if (mi !== null) {
        const keys = await db.getMeta('mikeys');
        if (mk === null || !Array.isArray(keys) || !keys.includes(mk)) return out({ error: 'member' }, 403);
      }
      const row = { id, ex: ex ? ev : 0, tilt: tilt ? 1 : 0, mae: mae ? 1 : 0, mi: mi, mk: mi === null ? null : mk, lead: al, updated_at: nowMs,
        inn: inn ? 1 : 0, c23: c23 ? cv : 0, kado: kado ? kv : 0 };
      if (!ex && !tilt && !mae && !inn && !c23 && !kado && mi === null) await db.delAlerts(id);
      else await db.putAlerts(row);
      await alertsChanged(deps, db, row, nowMs);
      return out({ ok: true }, 200);
    }

    // /favs
    const { fav, motor, lead, auto } = body;
    // cond が無い送り（push_client.js が古いまま埋め込まれたページ）は、預かっている条件を消さずに残す
    // 詳細条件検索のお気に入り条件(scond)と会員の印(mk)も同じ(送らないページは前のまま)
    const prev = (body.cond === undefined || body.scond === undefined || body.mk === undefined) ? ((await db.getFavs(id)) || {}) : {};
    const cond = body.cond === undefined ? (prev.cond || []) : body.cond;
    const scond = body.scond === undefined ? (prev.scond || []) : body.scond;
    const mk = body.mk === undefined ? (prev.mk || null) : body.mk;
    if (typeof auto !== 'boolean') return out({ error: 'auto' }, 400);
    if (!auto) { await db.delFavs(id); await favsChanged(deps, db, { id, fav: [], motor: [], lead: 0, auto: 0 }, nowMs); return out({ ok: true }, 200); }
    if (!Array.isArray(fav) || fav.length > 200 || !fav.every((x) => typeof x === 'string' && FAV_RE.test(x))) return out({ error: 'fav' }, 400);
    if (!Array.isArray(motor) || motor.length > 200 || !motor.every((x) => typeof x === 'string' && MOTOR_RE.test(x))) return out({ error: 'motor' }, 400);
    if (!Number.isInteger(lead) || lead < 0 || lead > 120) return out({ error: 'lead' }, 400);
    if (!okCond(cond)) return out({ error: 'cond' }, 400);
    if (!okScond(scond)) return out({ error: 'scond' }, 400);
    if (!okMk(mk)) return out({ error: 'mk' }, 400);
    const row = { id, fav: [...new Set(fav)], motor: [...new Set(motor)], lead, auto: 1, updated_at: nowMs,
      cond: cond.map((s) => ({ n: s.n, c: s.c.map((x) => [x[0], x[1], x[2], String(x[3])]), ...(s.fa === undefined ? {} : { fa: s.fa }) })),
      scond: cleanScond(scond), mk };
    await db.putFavs(row);
    await favsChanged(deps, db, row, nowMs);
    return out({ ok: true }, 200);
  } catch (e) {
    console.log('保存先の処理に失敗しました'); // 中身（宛先・鍵）は出さない
    return out({ error: 'server' }, 500);
  }
}

// 送信の fetch に時間切れを付ける（応答しない押し出し先で Cron 全体が止まらないように）。
// signal を渡し、渡された fetch が signal を見なくても時間で打ち切る
export function withTimeout(f, ms) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    const c = new AbortController();
    const timer = setTimeout(() => { c.abort(); reject(new Error('timeout')); }, ms);
    Promise.resolve().then(() => f(url, { ...init, signal: c.signal })).then(
      (r) => { clearTimeout(timer); resolve(r); },
      (e) => { clearTimeout(timer); reject(e); });
  });
}

// 送った札を残す時刻: そのレースの日（日本時間）の終わりまで。ただし送ってから最低30分
function sentExpire(key, nowMs) {
  const y = +key.slice(0, 4), m = +key.slice(4, 6), d = +key.slice(6, 8);
  const dayEnd = Date.UTC(y, m - 1, d + 1) - 9 * 3600 * 1000;
  return Math.max(nowMs + SENT_MIN_KEEP_MS, Number.isFinite(dayEnd) ? dayEnd : 0);
}

// 1回の Cron で送る上限（PUSH_BATCH で変えられる。1〜BATCH_CAP）
function batchSize(env) {
  const n = parseInt(String((env && env.PUSH_BATCH) || ''), 10);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, BATCH_CAP) : BATCH_DEFAULT;
}

// 1分おきの送信。返すのは数だけ（ログ・テスト用）
// 送る量: 1回あたり PUSH_BATCH 件（既定 400）を at の早い順に、50件ずつ同時に（同じ宛先は同じ組に入れず順に送る）。
// 1件ごとに5秒で打ち切り、始めてから40秒を過ぎたら新しい組は始めない（残りは次の分）。
// ふつう（押し出し先の応答 0.1〜0.5 秒）は 400 件が数秒で終わる。最悪（全部が時間切れ）でも 40 秒で 8組×50＝400 件まで。
export async function runCron(env, db, deps) {
  const now = deps.now();
  const sw = switchOf(env);
  // "0": 送らない。預かったもの（宛先・予約・お気に入り・送った札・回数）は全部消す（設計の「止めたら消す」）
  if (sw === 'off') { await db.wipe(); return { stopped: true, wiped: true, sent: 0 }; }
  // 未設定・"1" 以外の値: 送らないだけ（打ち間違い・入れ忘れで全員の宛先を消さないため）
  if (sw === 'hold') return { stopped: true, wiped: false, sent: 0 };
  // ALERTS_ENABLED（条件で届く通知）: "0" は、作ってある条件の通知の予約（books の src 'alert'・'mi'）と、条件の設定・機力指数・会員の印・読み取りの記録を、送るより前に消す
  // （この回から届かない）。お気に入り・ページの予約・宛先は消さない。/admin/day は "0" でも受けて保存してよい（次の回の Cron がここでまた消す）。
  // "1" は今までどおり。未設定・ほかの値は判定・予約づくりをしないだけで消さない（打ち間違いで全員の設定を消さないため）
  if (env && env.ALERTS_ENABLED === '0') await db.wipeAlerts();
  await db.sweep(now, HIT_KEEP_MS);
  const stat = { stopped: false, sent: 0, late: 0, gone: 0, retry: 0, dropped: 0, left: false, idle: 0 };
  // 60日使われなかった宛先を、予約・お気に入り・送った札と一緒に消す（数だけログに出す。宛先は出さない）
  stat.idle = await db.delIdle(now - IDLE_MS);
  if (stat.idle > 0) console.log(`60日使われなかった宛先を消しました: ${stat.idle}件`);
  // 10分以上遅れた予約は送らずに消す（数はログに出す。黙って消さない）
  stat.late = await db.delLate(now - LATE_MS);
  if (stat.late > 0) console.log(`送る時刻を10分以上すぎた予約を送らずに消しました: ${stat.late}件`);

  const vapid = { publicKey: env.VAPID_PUBLIC, privateKey: env.VAPID_PRIVATE, subject: env.VAPID_SUBJECT };
  const send = withTimeout(deps.fetch, deps.sendTimeoutMs || SEND_TIMEOUT_MS);
  // VAPID の Authorization は押し出し先（aud＝オリジン）ごとに1回の Cron で1回だけ作って使い回す（有効期限は12時間）
  const auths = new Map();
  const authFor = (endpoint) => {
    const aud = new URL(endpoint).origin;
    if (!auths.has(aud)) auths.set(aud, vapidHeaders(endpoint, vapid));
    return auths.get(aud);
  };
  // 1件送る（webpush.js の sendPush と同じ中身。違いは Authorization の使い回しだけ）。返すのは status
  const pushOne = async (sub, payload, ttl) => {
    const { body, headers } = await encryptPayload(sub, payload);
    const auth = await authFor(sub.endpoint);
    const res = await send(sub.endpoint, { method: 'POST', headers: { ...headers, ...auth, TTL: String(ttl), Urgency: 'high' }, body });
    return res.status;
  };
  const tick = deps.tick || Date.now;
  const began = tick();
  const limit = batchSize(env);
  const due = await db.dueBooks(now, limit + 1);
  if (due.length > limit) { due.length = limit; stat.left = true; }
  const gone = new Set();
  const one = async (b) => {
    if (gone.has(b.id)) return;
    // 送る直前に今の行を読み直す（読んだあとの取り消し・時刻の変更を効かせる）
    const cur = await db.getBook(b.id, b.key);
    if (!cur || cur.at > now) return;
    // 送っているあいだに同じレースが上書きされ、もう送った札があるもの（何分前の変更など）は送らずに消す（二度届かないように）
    if (await db.wasSent(cur.id, cur.key, now)) { await db.delBook(cur.id, cur.key); return; }
    const sub = await db.getSub(cur.id);
    if (!sub) { await db.delBook(cur.id, cur.key); return; }
    const payload = JSON.stringify({ title: cur.title, body: cur.body, url: cur.url, key: cur.key });
    // 預け時間は「10分遅れ」の線まで（それより後に届いても意味がない）
    const ttl = Math.max(60, Math.floor((cur.at + LATE_MS - now) / 1000));
    let st = 0;
    try { st = await pushOne(sub, payload, ttl); }
    catch (e) { console.log('通知の送信に失敗しました'); } // 鍵・宛先は出さない
    if (st === 404 || st === 410) { gone.add(cur.id); await db.delAll(cur.id); stat.gone++; return; }
    if (st >= 200 && st < 300) {
      await db.delBook(cur.id, cur.key, cur.at); // 送っているあいだに上書きされた予約は残す
      await db.markSent(cur.id, cur.key, sentExpire(cur.key, now));
      stat.sent++; return;
    }
    if (st === 0 || st === 429 || st >= 500) { stat.retry++; return; } // 一時的な失敗は残して次の分にもう一度（10分遅れたら消える）
    // そのほかの 4xx（400・403 の鍵の不一致・413 など）は送り直しても通らないので予約だけ消す。状態コードだけログに出す
    console.log(`押し出し先が予約を受けませんでした: ${st}`);
    await db.delBook(cur.id, cur.key, cur.at);
    stat.dropped++;
  };
  // 組づくり: at の早い順に最大 PARALLEL 件。同じ宛先は1組に1件だけ（410/404 のあと同じ宛先へ送らないため）
  let queue = due;
  while (queue.length > 0) {
    if (tick() - began > RUN_BUDGET_MS) { stat.left = true; break; }
    const pick = [], rest = [], ids = new Set();
    for (const b of queue) {
      if (pick.length < PARALLEL && !ids.has(b.id)) { ids.add(b.id); pick.push(b); } else rest.push(b);
    }
    await Promise.all(pick.map(one));
    queue = rest;
  }
  if (stat.left) console.log('送り切れなかった予約を次の分に回しました');
  // 毎朝のお気に入りの予約（daily.js の runDaily。store.js が deps.daily に入れる）。送信のあとで（送信を遅らせないため）。
  // ここで今すぐの時刻になった予約は次の分に送る。失敗しても Cron は続ける
  if (deps.daily) {
    try { await deps.daily(env, db, now); } catch (e) { console.log('お気に入りの予約づくりに失敗しました'); }
  }
  // 直前情報（展示タイム・チルト・スタート展示）の条件で届く通知の予約（alerts.js の runAlerts。store.js が deps.alerts に入れる）。
  // 速報を読みに行く fetch は latest.json と本体の最大2回。daily のあとで。失敗しても Cron は続ける
  if (deps.alerts) {
    try { await deps.alerts(env, db, now); } catch (e) { console.log('条件の通知の予約づくりに失敗しました'); }
  }
  // 機力指数（会員）の全端末の作り直し（alerts.js の runMi。PC が /admin/day で新しい機力指数か会員の印を送ったあと・日付が替わったあとに1回）。fetch はしない
  if (deps.mi) {
    try { await deps.mi(env, db, now); } catch (e) { console.log('機力指数の通知の予約づくりに失敗しました'); }
  }
  return stat;
}

const stubOf = (env) => env.STORE.get(env.STORE.idFromName('main'));

export default {
  async fetch(req, env) {
    // Cron の入口は外からは呼ばせない（scheduled からだけ保存先へ渡す）
    if (new URL(req.url).pathname === CRON_PATH) return new Response('not found', { status: 404 });
    return stubOf(env).fetch(req);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(stubOf(env).fetch(new Request('https://push.internal' + CRON_PATH, { method: 'POST' })));
  },
};
