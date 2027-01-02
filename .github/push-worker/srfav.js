// 詳細条件検索（Boat Board・会員）のお気に入り条件（2026/12/12）。
// ・PC（push_srch.py）が毎晩 POST /admin/sday で送る各艇の数字を meta 'sv_days'（日付ごと・新しい2日分）に置く。会員の数字は Worker の中だけ。
// ・判定は Boat Board の srHit と同じ（数字と・ほかの艇と・レースの中で何番目まで・最低走数・場とグレードの絞り込み）。
//   数字は画面の式で PC が出したものなので、ここは比べ方だけ。条件の数字が入っていない行が1つでもあれば合わない（画面の searchRaces と同じ）。
// ・会員かどうかは、機力指数の通知と同じ会員の印（meta 'mikeys'。push_mi.py が /admin/day で送る）で確かめる。
// ・選び方はお気に入り条件（番組表）と同じ: ★を付けた時刻か0時より締切があとのレースから、締切の早い順に1つの条件で10まで。
export const META_SV_DAYS = 'sv_days';
export const META_SV_STAMP = 'sv_stamp';   // /admin/sday が今日の分を受けた時刻。変わったら毎朝の予約を全端末で作り直す
export const MAX_SV_BODY = 1500 * 1000;
const SR_WK = [1, 2, 3, 4, 5, 6];
const KEY_RE = /^[A-Za-z0-9_]{1,20}$/;
const CODE_RE = /^\d{8}[A-Z]{3}\d{2}$/;
const W_RE = /^(?:[1-6]|any|any46)$/;
const MK_RE = /^[0-9a-f]{64}$/;

// ---- PC から受ける数字の形を確かめる（不正なら null）----
export function cleanSvDay(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (typeof b.date !== 'string' || !/^\d{8}$/.test(b.date)) return null;
  const ks = b.ks;
  if (!Array.isArray(ks) || ks.length < 1 || ks.length > 64) return null;
  for (const k of ks) {
    if (!Array.isArray(k) || k.length !== 5 || typeof k[0] !== 'string' || !KEY_RE.test(k[0]) || !['s', 'c', ''].includes(k[1])
      || !Number.isInteger(k[2]) || k[2] < 0 || k[2] > 6 || ![0, 1].includes(k[3]) || ![0, 1].includes(k[4])) return null;
  }
  if (!b.races || typeof b.races !== 'object' || Array.isArray(b.races)) return null;
  const ents = Object.entries(b.races);
  if (ents.length < 1 || ents.length > 400) return null;
  const L = ks.length + 2, races = {};
  for (const [code, r] of ents) {
    if (!CODE_RE.test(code) || code.slice(0, 8) !== b.date || !r || typeof r !== 'object') return null;
    if (typeof r.v !== 'string' || r.v.length > 10 || typeof r.g !== 'string' || r.g.length > 20) return null;
    if (!r.b || typeof r.b !== 'object' || Array.isArray(r.b)) return null;
    const bb = {};
    for (const [w, a] of Object.entries(r.b)) {
      if (!/^[1-6]$/.test(w) || !Array.isArray(a) || a.length !== L) return null;
      if (!a.every((x) => x === null || (typeof x === 'number' && Number.isFinite(x)))) return null;
      bb[w] = a;
    }
    races[code] = { v: r.v, g: r.g, b: bb };
  }
  return { date: b.date, ks: ks.map((k) => [...k]), races };
}

// ---- 端末から受ける条件の形を確かめる ----
// scond: [{n: 名前, c: [{w, m, op: 'ge'|'le', v, k?: 'v'|'b'|'r', o?: 1〜6}], vs: [場名], gs: [グレード], mn: 最低走数, fa?: ★の時刻}]（3つまで）
export function okScond(sc) {
  if (!Array.isArray(sc) || sc.length > 3) return false;
  return sc.every((s) => s && typeof s === 'object' && !Array.isArray(s) && typeof s.n === 'string' && s.n.length >= 1 && s.n.length <= 30
    && (s.fa === undefined || (Number.isInteger(s.fa) && s.fa >= 0))
    && Number.isInteger(s.mn) && s.mn >= 0 && s.mn <= 1000
    && Array.isArray(s.vs) && s.vs.length <= 24 && s.vs.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 10)
    && Array.isArray(s.gs) && s.gs.length <= 10 && s.gs.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 20)
    && Array.isArray(s.c) && s.c.length >= 1 && s.c.length <= 12
    && s.c.every((x) => x && typeof x === 'object' && !Array.isArray(x) && W_RE.test(String(x.w)) && typeof x.m === 'string' && KEY_RE.test(x.m)
      && (x.op === 'ge' || x.op === 'le') && (typeof x.v === 'number' || typeof x.v === 'string') && String(x.v).length >= 1 && String(x.v).length <= 12
      && Number.isFinite(+x.v) && (x.k === undefined || ['v', 'b', 'r'].includes(x.k))
      && (x.k !== 'b' || (Number.isInteger(+x.o) && +x.o >= 1 && +x.o <= 6))));
}
// 保存する形にそろえる（要る項目だけ）
export function cleanScond(sc) {
  return sc.map((s) => ({
    n: s.n, mn: s.mn, vs: [...s.vs], gs: [...s.gs], ...(s.fa === undefined ? {} : { fa: s.fa }),
    c: s.c.map((x) => ({ w: String(x.w), m: x.m, op: x.op, v: +x.v, ...(x.k && x.k !== 'v' ? { k: x.k } : {}), ...(x.k === 'b' ? { o: +x.o } : {}) })),
  }));
}
export const okMk = (mk) => mk === null || (typeof mk === 'string' && MK_RE.test(mk));

// ---- 判定（Boat Board の srX・srHit と同じ）----
function srX(sv, ki, race, waku, minN) {
  const a = race.b[String(waku)]; if (!a) return null;
  const x = a[ki]; if (x === null || x === undefined) return null;
  const gate = sv.ks[ki][1], L = sv.ks.length;
  if (gate === 's') { const n = a[L]; if (!n || n < minN) return null; }
  else if (gate === 'c') { const n = a[L + 1]; if (n === null || n === undefined || n < minN) return null; }
  return { waku, x };
}
export function srHit(sv, race, cd, minN) {
  const ki = sv.ks.findIndex((k) => k[0] === cd.m); if (ki < 0) return false;
  const [, , fixed, inPair, pct] = sv.ks[ki];
  const k = cd.k || 'v', ge = cd.op === 'ge', v = pct ? +cd.v / 100 : +cd.v;
  const ws = fixed ? [fixed] : cd.w === 'any' ? SR_WK.filter((w) => !(inPair && w === 1)) : cd.w === 'any46' ? [4, 5, 6] : [+cd.w];
  let xs = ws.map((w) => srX(sv, ki, race, w, minN)).filter(Boolean);
  if (k === 'b') {
    const o = srX(sv, ki, race, +cd.o, minN); if (!o) return false;
    xs = xs.filter((a) => { const d = ge ? a.x - o.x : o.x - a.x; return a.waku !== o.waku && (v > 0 ? d >= v - 1e-9 : d > 1e-9); });
    return xs.length > 0;
  }
  if (k === 'r') {
    const all = (inPair ? [2, 3, 4, 5, 6] : SR_WK).map((w) => srX(sv, ki, race, w, minN)).filter(Boolean);
    return xs.some((a) => 1 + all.filter((z) => (ge ? z.x > a.x + 1e-9 : z.x < a.x - 1e-9)).length <= +cd.v);
  }
  return xs.some((a) => (ge ? a.x >= v - 1e-9 : a.x <= v + 1e-9));
}
// 1つの保存条件がレースに合うか（数字の入っていない行・知らない項目があれば合わない。行が1つも無ければ合わない）
export function srSetHit(sv, race, s) {
  if (!race || !Array.isArray(s.c) || s.c.length === 0) return false;
  if (s.vs.length && !s.vs.includes(race.v)) return false;
  if (s.gs.length && !s.gs.includes(race.g)) return false;
  const minN = Number.isFinite(+s.mn) ? +s.mn : 10;
  return s.c.every((cd) => cd.v !== '' && cd.v !== null && cd.v !== undefined && !isNaN(+cd.v) && srHit(sv, race, cd, minN));
}

// 条件ごとに通知するレース {レースコード: [名前]}。rs は今日のレース [{r, t(締切ミリ秒)}] を締切・コードの順に並べたもの
export function srPicks(sv, rs, scond, day0, limit) {
  const out = {};
  if (!sv || !Array.isArray(scond)) return out;
  for (const s of scond.slice(0, 3)) {
    const base = Math.max(day0, Number.isFinite(+s.fa) ? +s.fa : 0);
    let n = 0;
    for (const { r, t } of rs) {
      if (n >= limit) break;
      if (t <= base || !srSetHit(sv, sv.races[String(r.code)], s)) continue;
      (out[r.code] = out[r.code] || []).push(s.n); n++;
    }
  }
  return out;
}

// 今日の数字（無ければ null）。メモリに置き、受けた時刻（sv_stamp）が変わったら読み直す
let cache = null;
export function _resetSvForTest() { cache = null; }
export async function svDayOf(db, today) {
  const stamp = (await db.getMeta(META_SV_STAMP)) || '';
  if (cache && cache.date === today && cache.stamp === stamp) return cache.sv;
  const days = await db.getMeta(META_SV_DAYS);
  const sv = days && days[today] ? days[today] : null;
  cache = { date: today, stamp, sv };
  return sv;
}
// 端末が会員か（mk が今の会員の印にある）
export async function isMember(db, mk) {
  if (!mk) return false;
  const keys = await db.getMeta('mikeys');
  return Array.isArray(keys) && keys.includes(mk);
}
// PC から受けた数字を置く（新しい2日分だけ）。今日の分が変わったら sv_stamp を新しくする
export async function putSvDay(db, c, now) {
  const today = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const days = (await db.getMeta(META_SV_DAYS)) || {};
  const oldToday = JSON.stringify(days[today] || null);
  days[c.date] = { ks: c.ks, races: c.races };
  for (const d of Object.keys(days).sort().slice(0, -2)) delete days[d];
  await db.setMeta(META_SV_DAYS, days);
  if (JSON.stringify(days[today] || null) !== oldToday) await db.setMeta(META_SV_STAMP, String(now));
}
