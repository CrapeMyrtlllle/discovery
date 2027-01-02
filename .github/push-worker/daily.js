// 毎朝のお気に入りの予約（通知の Worker の中。設計: docs\superpowers\specs\2026-12-04-push-design.md）。
// アプリを開かない日も、預かったお気に入り（選手の登録番号・"場コード2桁-号機"）が出るレースを、その端末の「何分前」で予約する。
// 元データは公開中のマイページの出走データ https://discovery-kyotei.com/my/my_data.js（公開のとき data_guard.py で読みにくくしてある）。
// 1分おきの Cron（index.js の runCron）が止めるスイッチのあと・送信のあとで runDaily を呼ぶ。決まり:
// ・取りに行くのは、その日の分を作る前は5分に1回、作ったあとは30分に1回まで（Cron の外への fetch は送信と分け合う。送信は最大 800）。
//   作ったあとは ETag が同じ（304）なら中身を読まない。1回の取得は10秒で打ち切る。
// ・データの日付が日本時間の今日でなければ作らない（夜に出る翌日分・前の日のまま）。今日の分が出た時点で作る。
// ・作ったら「作った日付と元データの作成時刻（built）」を記録し、同じなら作り直さない。作成時刻が変わったら作り直す
//   （予約の保存は /book と同じ storeBook に src 'daily' で。ページの予約は書きかえない・送ったレースは入れ直さない・上限も同じ。
//    お気に入りに当たらなくなった毎朝の予約は消す）。
// ・今日のデータ（要る項目だけ）はメモリと SQLite（meta 'day'）に置き、/favs でお気に入りが変わったら rebuildFavs がその端末の
//   今日の分をすぐ作り直す（眠ったあとも SQLite から読む）。今日のデータがまだ無ければ「作り直し待ち」にして次の Cron ですぐ取りに行く。
// ・時間の枠（15秒）を過ぎたら途中でやめ、済んだ端末の位置を残して次の取得で続きから（端末は id の順）。同時には動かない。
// ・文面は fav_core.js の ntfy の文（題「場R 締切HH:MM」・★の選手・★のモーター（motorLine）・6艇の名前）と同じ。押すと番組表のそのレース。
// ・宛先の id は返す値・ログ・記録のどこにも出さない（数だけ）。
import { storeBook, okBookText, withTimeout } from './index.js';
import { srPicks, svDayOf, isMember, META_SV_STAMP } from './srfav.js';

export const DATA_URL = 'https://discovery-kyotei.com/my/my_data.js';
export const BOARD_URL = 'https://discovery-kyotei.com/race/';   // 詳細条件検索のお気に入り条件だけのレースは Boat Board のそのレース(機力指数の通知と同じ行き先)
export const PAGE_URL = 'https://discovery-kyotei.com/today/';    // 押したら開く番組表（マイページの通知と同じ行き先。#c＋レースコード）
export const FETCH_EVERY_MS = 5 * 60 * 1000;               // その日の分を作る前の取得の間隔
export const DONE_RECHECK_MS = 30 * 60 * 1000;             // 作ったあとの取得の間隔（作り直しがあるか）
const FETCH_TIMEOUT_MS = 10 * 1000;                        // 1回の取得の時間切れ
const BUDGET_MS = 15 * 1000;                               // 1回の予約づくりの時間の枠
const META_KEY = 'daily';                                  // 記録（作った日付・作成時刻・取りに行った時刻・ETag・続きの位置・作り直し待ち）
const DAY_KEY = 'day';                                     // 今日の出走データ（要る項目だけ）
const MAX_PENDING = 5000;                                  // 作り直し待ちの端末の数の上限（宛先の総数と同じ）
const DAY_MS = 86400 * 1000, JST_MS = 9 * 3600 * 1000;

// data_guard.py の JS_DECODER を移したもの（ASCII の95文字の置き換えと、ひらがな〜漢字のずらしを戻す）
const DZ_KEY = "39`uyzqE}!+%#?x=>Z0ewrk2IpL.Q ~nAO6N)H41TYBfsaVi]tC|;U{JdgGcP[<W\\:@_mo(&K^MF'/DX-*$8SRh,j75bvl\"";
const CJK_LO = 0x3041, CJK_HI = 0x9fff, CJK_N = CJK_HI - CJK_LO + 1, CJK_OFF = 12345;
let DZ_MAP = null;
function dz(s) {
  if (!DZ_MAP) {
    const m = new Uint16Array(65536);
    for (let i = 0; i < 65536; i++) m[i] = i;
    for (let i = 0; i < 95; i++) m[DZ_KEY.charCodeAt(i)] = 32 + i;
    for (let i = CJK_LO; i <= CJK_HI; i++) m[i] = CJK_LO + (i - CJK_LO + CJK_N - CJK_OFF) % CJK_N;
    DZ_MAP = m;
  }
  const B = 8192, a = new Uint16Array(B), o = [];
  for (let i = 0; i < s.length; i += B) {
    const e = Math.min(s.length, i + B);
    let k = 0;
    for (let j = i; j < e; j++) a[k++] = DZ_MAP[s.charCodeAt(j)];
    o.push(String.fromCharCode.apply(null, k < B ? a.subarray(0, k) : a));
  }
  return o.join('');
}

// my_data.js の中身（文字列）→ データ。読みにくくした形 window.MYDATA=JSON.parse(__dz("…")); と、
// そのままの形 window.MYDATA={…}; のどちらも読む。形が違う・date や races が無いときは null
export function decodeMyData(text) {
  try {
    const s = String(text || '');
    const m = /^\s*window\.MYDATA\s*=\s*/.exec(s);
    if (!m) return null;
    const rest = s.slice(m[0].length).trim();
    let d;
    const g = /^JSON\.parse\(__dz\(("(?:[^"\\]|\\.)*")\)\)\s*;?$/.exec(rest);
    if (g) d = JSON.parse(dz(JSON.parse(g[1])));
    else d = JSON.parse(rest.replace(/;\s*$/, ''));
    if (!d || typeof d !== 'object' || !/^\d{8}$/.test(String(d.date)) || !Array.isArray(d.races)) return null;
    return d;
  } catch (e) { return null; }
}

// 日本時間の日付 "YYYYMMDD"
export function jstDate(nowMs) { return new Date(nowMs + JST_MS).toISOString().slice(0, 10).replace(/-/g, ''); }

// 予約のキー: ページが ntfy に送る番号と同じ形 日付-場コード(英字3)-R（例 20261204-KRT-1。fav_core.js の bbKey・Boat Board の ntKey・bb_bell.py と同じ）
export function raceKey(r) { const c = String(r.code); return `${c.slice(0, 8)}-${c.slice(8, -2)}-${r.rno}`; }

// 締切の時刻（ミリ秒）。日付 "YYYYMMDD" と dl "HH:MM"（日本時間）から。読めなければ NaN
export function deadline(date, dl) {
  const t = /^(\d{1,2}):(\d{2})$/.exec(String(dl || ''));
  if (!t) return NaN;
  return Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +t[1], +t[2]) - JST_MS;
}

// お気に入り条件(2026/12/12)。判定はマイページの condTest と同じ(各艇の数字 cv・並び ck は make_my_page が cond_values.py で入れる)
export const LIMIT_CONDRACE = 10;   // 1つの条件で通知するのは1日10レースまで(fav_core.js と同じ)
export function condMatch(ck, cs, r) {
  let used = 0;
  for (const [tg, k, op, val] of cs) {
    const i = ck.indexOf(k); if (i < 0 || val === '' || val == null || isNaN(+val)) continue;
    used++;
    const ok = r.e.some((e) => { if (!(tg === 'any' || (tg === 'any46' ? e.waku >= 4 : e.waku === +tg))) return false;
      const v = (e.cv || [])[i]; return v != null && (op === '>=' ? v >= +val - 1e-7 : v <= +val + 1e-7); });
    if (!ok) return false;
  }
  return used > 0;
}
// 条件ごとに通知するレース: ★を付けた時刻(前の日以前なら0時)より締切があとのレースから、締切の早い順(同じならレースコード順)に10まで。
// ページ(fav_core.js の直接の通知のとき)も同じ決まりで選ぶので、どちらが予約しても同じレースになる。返すのは { レースコード: [条件の名前] }
// 今日のレースを締切の早い順(同じならレースコード順)に [{r, t}]
function sortedRaces(data) {
  const date = String(data.date);
  return data.races.filter((r) => r && Array.isArray(r.e) && String(r.code || '').slice(0, 8) === date)
    .map((r) => ({ r, t: deadline(date, r.dl) })).filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t || (String(a.r.code) < String(b.r.code) ? -1 : String(a.r.code) > String(b.r.code) ? 1 : 0));
}
export function condPicks(data, cond) {
  const out = {}, date = String(data.date), ck = (data.ck || []).map((x) => (Array.isArray(x) ? x[0] : x));
  if (!Array.isArray(cond) || !cond.length || !ck.length) return out;
  const day0 = deadline(date, '00:00');
  const rs = sortedRaces(data);
  for (const s of cond.slice(0, 3)) {
    if (!s || !Array.isArray(s.c)) continue;
    const base = Math.max(day0, Number.isFinite(+s.fa) ? +s.fa : 0);
    let n = 0;
    for (const { r, t } of rs) {
      if (n >= LIMIT_CONDRACE) break;
      if (t <= base || !condMatch(ck, s.c, r)) continue;
      (out[r.code] = out[r.code] || []).push(s.n); n++;
    }
  }
  return out;
}

// fav_core.js と同じ印・文面
const motorKey = (jcd, motor) => jcd == null || motor == null || jcd === '' || motor === '' || isNaN(+jcd) || isNaN(+motor) ? null
  : `${String(+jcd).padStart(2, '0')}-${+motor}`;
const motorLine = (r, e) => `★${e.waku}号艇 ${r.venue}${e.motor}号機`;

// 1つの端末のお気に入り（favs の行 {fav, motor, lead, cond, scond}）で、その日の予約を作る。nowMs は今の時刻（ミリ秒）。
// データの日付が日本時間の今日でないときは []。締切を過ぎたレースは作らない。送る時刻（締切 − lead 分）を過ぎて締切前なら今すぐ
// sv は詳細条件検索の今日の数字（会員の端末だけ渡す。無ければ詳細条件検索のお気に入り条件は作らない）
export function favBookings(data, fav, nowMs, sv = null) {
  if (!data || !Array.isArray(data.races) || !fav) return [];
  const date = String(data.date);
  if (date !== jstDate(nowMs)) return [];
  const favs = new Set(Array.isArray(fav.fav) ? fav.fav : []);
  const motors = new Set(Array.isArray(fav.motor) ? fav.motor : []);
  const picks = condPicks(data, fav.cond);
  const spicks = sv && Array.isArray(fav.scond) && fav.scond.length
    ? srPicks(sv, sortedRaces(data), fav.scond, deadline(date, '00:00'), LIMIT_CONDRACE) : {};
  if (favs.size === 0 && motors.size === 0 && Object.keys(picks).length === 0 && Object.keys(spicks).length === 0) return [];
  const lead = Number.isFinite(+fav.lead) ? +fav.lead : 20;
  const out = [];
  for (const r of data.races) {
    if (!r || !Array.isArray(r.e) || String(r.code || '').slice(0, 8) !== date) continue;
    const pl = r.e.filter((e) => favs.has(e.reg));
    const mo = r.e.filter((e) => motors.has(motorKey(r.jcd, e.motor)));
    const cn = (picks[r.code] || []).concat((spicks[r.code] || []).filter((n) => !(picks[r.code] || []).includes(n)));
    if (pl.length === 0 && mo.length === 0 && cn.length === 0) continue;
    const onlySr = pl.length === 0 && mo.length === 0 && !(picks[r.code] || []).length;   // 詳細条件検索だけ → 押したら Boat Board
    const t = deadline(date, r.dl);
    if (!Number.isFinite(t) || t <= nowMs) continue;
    const lines = cn.map((n) => `お気に入り条件「${n}」に合うレース`);   // ページの通知と同じく先頭に
    pl.forEach((e) => lines.push(`★${e.waku}号艇 ${e.name}（${e.cls}）`));
    mo.forEach((e) => lines.push(motorLine(r, e)));
    lines.push(r.e.map((e) => `${e.waku}${String(e.name ?? '').replace(/\s/g, '')}`).join(' / '));
    out.push({
      key: raceKey(r),
      at: Math.max(nowMs, t - lead * 60 * 1000),
      title: `${r.venue}${r.rno}R 締切${r.dl}`,
      body: lines.join('\n').slice(0, 300),
      url: onlySr ? `${BOARD_URL}#${String(r.code).slice(8, -2)}-${+r.rno}` : `${PAGE_URL}#c${r.code}`,
    });
  }
  return out;
}

let running = false; // 同時に動かない（Durable Object は1つなので、この印で足りる）
let cache = null;    // 今日の出走データ（要る項目だけ）。眠ると消えるので、SQLite の meta 'day' にも置く
export function _resetForTest() { running = false; cache = null; }
// 眠ったあと（cache が消えた）を試すため、メモリの写しだけを消す（SQLite の写しは残る）
export function _dropCacheForTest() { cache = null; }

// 予約づくりに要る項目だけにした出走データ（SQLite に置く。約 40KB）
function slim(d) {
  return {
    date: String(d.date), built: String(d.built || ''),
    ck: Array.isArray(d.ck) ? d.ck.map((x) => (Array.isArray(x) ? x[0] : x)) : [],   // お気に入り条件の項目の並び
    races: d.races.filter((r) => r && Array.isArray(r.e)).map((r) => ({
      code: r.code, venue: r.venue, jcd: r.jcd, rno: r.rno, dl: r.dl,
      e: r.e.map((e) => ({ waku: e.waku, reg: e.reg, name: e.name, cls: e.cls, motor: e.motor, cv: Array.isArray(e.cv) ? e.cv : [] })),
    })),
  };
}

// 今日のデータ（メモリ → SQLite の順に探す）。無ければ null
export async function dayData(db, today) {
  if (!cache || cache.date !== today) {
    const d = await db.getMeta(DAY_KEY);
    cache = d && d.date === today ? d : null;
  }
  return cache;
}

// 1つの端末の今日の予約をそろえる（data は今日のデータ）。お気に入りのレースは src 'daily' で入れ（毎朝の予約どうしは新しい時刻・文面で上書き、
// ページの予約・送ったレースはそのまま）、お気に入りに当たらなくなった 'daily' の予約は消す。ページの予約（🔔）は消さない
async function syncDevice(db, row, data, now, stat) {
  const want = new Set();
  if (row.auto && data) {
    // 詳細条件検索のお気に入り条件は会員の端末だけ(会員の印が今の印にある)。今日の数字がまだ無ければ作らない
    const sv = Array.isArray(row.scond) && row.scond.length && (await isMember(db, row.mk)) ? await svDayOf(db, String(data.date)) : null;
    for (const b of favBookings(data, row, now, sv)) {
      if (!okBookText(b.key, b.title, b.body, b.url)) { stat.skipped++; continue; }
      want.add(b.key);
      const st = await storeBook(db, { id: row.id, ...b, src: 'daily' }, now);
      if (st === 'ok') stat.booked++;
      else if (st === 'kept') stat.kept++;
      else if (st === 'sent') stat.sent++;
      else { stat.skipped++; if (st === 'full') break; } // 上限（1宛先 300 件・総数）に当たった端末はそこまで
    }
  }
  for (const b of await db.listBooks(row.id)) {
    if (b.src === 'daily' && !want.has(b.key)) { await db.delBook(row.id, b.key); stat.removed++; }
  }
}
const newStat = () => ({ booked: 0, kept: 0, sent: 0, skipped: 0, removed: 0, devices: 0, left: false });

// /favs のあと（お気に入り・何分前・自動のオンオフが変わった端末）。今日のデータ（メモリか SQLite）でその端末の予約をすぐそろえる。
// 自動オフは毎朝の予約を全部消す。今日のデータがまだ無いときは「作り直し待ち」に入れ、次の Cron ですぐ取りに行って作る
export async function rebuildFavs(db, row, now) {
  const stat = newStat();
  if (!row.auto) { await syncDevice(db, row, null, now, stat); return stat; }
  const data = await dayData(db, jstDate(now));
  if (!data) {
    const meta = (await db.getMeta(META_KEY)) || {};
    meta.rebuild = [...new Set([...(meta.rebuild || []), row.id])].slice(-MAX_PENDING);
    meta.fetchedAt = 0;   // 次の Cron ですぐ取りに行く
    await db.setMeta(META_KEY, meta);
    return { pending: true };
  }
  await syncDevice(db, row, data, now, stat);
  return stat;
}

// 1分おきの Cron から呼ぶ。返すのは数だけ（宛先の id は出さない）。
// opts: { fetch, timeoutMs, budgetMs, tick }（テスト用。ふだんは store.js が fetch だけ渡す）
export async function runDaily(env, db, now, opts = {}) {
  if (running) return { busy: true };
  running = true;
  try {
    const today = jstDate(now);
    const meta = (await db.getMeta(META_KEY)) || {};
    const pending = Array.isArray(meta.rebuild) && meta.rebuild.length > 0;
    const doneToday = meta.doneDate === today;
    const every = doneToday ? DONE_RECHECK_MS : FETCH_EVERY_MS;
    if (meta.fetchedAt && now - meta.fetchedAt < every && now >= meta.fetchedAt) return { skip: true };
    // 取りに行った時刻は先に残す（取れなかったときも、すぐには取り直さない）
    meta.fetchedAt = now;
    await db.setMeta(META_KEY, meta);

    const have = await dayData(db, today);
    const f = withTimeout(opts.fetch || ((...a) => fetch(...a)), opts.timeoutMs || FETCH_TIMEOUT_MS);
    // ETag は今日の分を作って、その中身が手元（メモリか SQLite）にあるときだけ使う
    const headers = doneToday && meta.etag && have ? { 'If-None-Match': meta.etag } : {};
    let res, text, data, etag = meta.etag || '';
    try {
      res = await f(DATA_URL, { headers });
      if (res.status === 304) data = have;
      else if (!res.ok) { console.log(`出走データを取れませんでした: ${res.status}`); return { error: res.status }; }
      else { text = await res.text(); etag = res.headers.get('ETag') || ''; }
    } catch (e) { console.log('出走データを取れませんでした（時間切れ・通信）'); return { error: 'fetch' }; }
    if (!data) {
      const d = decodeMyData(text);
      if (!d) { console.log('出走データの形が読めませんでした'); return { error: 'shape' }; }
      if (String(d.date) !== today) return { notToday: true };   // 作り直し待ちも、今日の分が出るまで待つ
      data = slim(d);
      if (!have || have.built !== data.built) await db.setMeta(DAY_KEY, data);
      cache = data;
    }
    // 詳細条件検索の数字(sv_stamp)・会員の印(mi_stamp)が変わったときも全端末を作り直す
    const stamp = `${data.date}|${data.built || ''}|${(await db.getMeta(META_SV_STAMP)) || ''}|${(await db.getMeta('mi_stamp')) || ''}`;
    const stat = newStat();
    // 作り直し待ちの端末（/favs のときに今日のデータが無かった）を先に
    if (pending) {
      for (const id of meta.rebuild) {
        const row = await db.getFavs(id);
        if (row) { await syncDevice(db, row, data, now, stat); stat.devices++; }
      }
      meta.rebuild = [];
    }
    if (meta.done === stamp) {
      meta.etag = etag; await db.setMeta(META_KEY, meta);
      return res.status === 304 ? { ...stat, unchanged: true } : { ...stat, same: true };
    }

    // 全端末（id の順）。時間の枠を過ぎたら、済んだところ（meta.cursor）を残して次の取得で続きから
    const tick = opts.tick || Date.now;
    const began = tick();
    const budget = opts.budgetMs || BUDGET_MS;
    const after = meta.cursor && meta.cursor.stamp === stamp ? meta.cursor.after : '';
    const rows = (await db.allFavs()).filter((r) => r.auto && r.id > after).sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const row of rows) {
      if (tick() - began > budget) { stat.left = true; break; }
      await syncDevice(db, row, data, now, stat);
      stat.devices++;
      meta.cursor = { stamp, after: row.id };
    }
    if (stat.left) {
      // 記録（done）は付けない。ETag も使わない（304 で飛ばされないように）
      delete meta.etag;
      console.log('お気に入りの予約づくりが時間の枠を過ぎました。次の取得で続けます');
    } else {
      meta.done = stamp; meta.doneDate = today; meta.etag = etag; delete meta.cursor;
    }
    await db.setMeta(META_KEY, meta);
    if (stat.booked > 0) console.log(`お気に入りの予約を作りました: ${stat.booked}件（${stat.devices}台）`);
    return stat;
  } finally { running = false; }
}
