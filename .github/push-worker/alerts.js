// 直前情報（展示タイム・チルト・スタート展示の進入）の判定。純粋な関数だけ（通知の送り先は index.js / daily.js 側）。
import { PAGE_URL, jstDate, deadline, raceKey, dayData } from './daily.js';
import { storeBook, okBookText, withTimeout, EX_GAPS, C23_GAPS, KADO_GAPS } from './index.js';

const FETCH_TIMEOUT_MS = 10 * 1000;       // 速報の1回の取得の時間切れ
const BUDGET_MS = 15 * 1000;              // 1回の予約づくりの時間の枠（daily.js と同じ）
const META_CURSOR = 'alerts_cursor';      // 枠を過ぎた updated の続きの位置 {stamp, after}
const META_LIVE = 'alerts_live';          // 最後に読み終えた速報の updated
export const LIVE_URL_DEFAULT = 'https://discovery-live.crapemyrtlllle.workers.dev/live/';
const UA = 'discovery-push/1.0 (+https://discovery-kyotei.com/)';   // 速報は User-Agent が無いと 403

const EX_GAP = 6;   // 展示タイムの1位と2位の差（100分の1秒）の、選べるいちばん小さい値。端末ごとの秒数で絞る（2026/12/12）
// alerts.ex の値から、その端末の秒数（100分の1秒）。1 は秒数を選ぶ前の「オン」（0.08）。0・ほかはオフ
export function exThr(v) {
  if (v === 1 || v === true) return 8;
  return EX_GAPS.includes(v) ? v : 0;
}

// pre: 速報の1レース分 { ex, tilt, sst }。sst は進入の順 [艇, ST, 印]（添字+1 がコース）
export function judgeRace(pre) {
  const p = pre || {};
  let ex = null;
  const ts = [];
  for (const [b, v] of Object.entries(p.ex || {})) {
    const s = String(v ?? '').trim();
    if (s === '') continue;
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) continue;   // 0.00 などは取れていない（比べない）
    ts.push([Number(b), Math.round(n * 100)]);   // 100倍して丸める（浮動小数の誤差を避ける）
  }
  if (ts.length >= 5) {   // 6艇そろってから（欠場で5艇以下はいる艇だけ）。途中の2〜4艇では判定しない
    ts.sort((a, b) => a[1] - b[1]);
    const gap = ts[1][1] - ts[0][1];
    if (gap >= EX_GAP) ex = { boat: ts[0][0], gap: gap / 100 };   // 0.06 以上で当たり。端末ごとの秒数は runAlerts で絞る
  }
  const tl = [];
  for (const [b, v] of Object.entries(p.tilt || {})) {
    const n = parseFloat(String(v ?? '').trim());
    if (Number.isFinite(n) && n >= 3) tl.push(Number(b));
  }
  tl.sort((a, b) => a - b);
  let mae = null;
  const sst = Array.isArray(p.sst) ? p.sst : [];
  const nSst = sst.filter((x) => x && Number(x[0]) > 0).length;
  for (let i = 0; i < Math.min(3, sst.length) && nSst >= 5; i++) {   // 進入が5艇以上出てから
    const b = Number(sst[i] && sst[i][0]);
    if (b === 5 || b === 6) { mae = { boat: b, course: i + 1 }; break; }
  }
  // 2026/12/12 展示タイムとスタート展示の進入から3つ（どれも展示タイム・進入が5艇以上そろってから。差は100分の1秒）
  //   inn＝1コースの艇の展示タイムが5位以下（同じタイムは上の順位）・c23＝3コースが2コースより速い差・kado＝4コース（カド）が3コース（カド受け）より速い差
  let inn = null, c23 = null, kado = null;
  const exOf = new Map(ts);
  const cb = (c) => Number(sst[c - 1] && sst[c - 1][0]);
  if (ts.length >= 5 && nSst >= 5) {
    const b1 = cb(1);
    if (exOf.has(b1)) {
      const rank = 1 + ts.filter((x) => x[1] < exOf.get(b1)).length;
      if (rank >= 5) inn = { boat: b1, rank };
    }
    const g = (slow, fast) => (exOf.has(cb(slow)) && exOf.has(cb(fast)) ? exOf.get(cb(slow)) - exOf.get(cb(fast)) : 0);
    const g23 = g(2, 3), g34 = g(3, 4);
    if (g23 >= C23_GAPS[0]) c23 = { b2: cb(2), b3: cb(3), gap: g23 / 100 };
    if (g34 >= KADO_GAPS[0]) kado = { b3: cb(3), b4: cb(4), gap: g34 / 100 };
  }
  return { ex, tilt: tl.length ? tl : null, mae, inn, c23, kado };
}

// race: 毎朝のデータの1レース（venue・rno・dl・code）
export function alertText(kind, race, hit) {
  const head = `${race.venue}${race.rno}R 締切${race.dl}`;
  const url = `${PAGE_URL}#c${race.code}`;
  if (kind === 'ex') return { title: `展示タイム ${head}`, body: `${hit.boat}号艇が2位より${hit.gap.toFixed(2)}秒速い`, url };
  if (kind === 'tilt') return { title: `チルト3度 ${head}`, body: `${hit.join('・')}号艇がチルト+3.0`, url };
  if (kind === 'inn') return { title: `インの展示 ${head}`, body: `1コースの${hit.boat}号艇の展示タイムが${hit.rank}位`, url };
  if (kind === 'c23') return { title: `3コースが速い ${head}`, body: `3コースの${hit.b3}号艇が2コースの${hit.b2}号艇より${hit.gap.toFixed(2)}秒速い`, url };
  if (kind === 'kado') return { title: `カドが速い ${head}`, body: `カドの${hit.b4}号艇がカド受けの${hit.b3}号艇より${hit.gap.toFixed(2)}秒速い`, url };
  if (kind === 'mae') return { title: `前付け ${head}`, body: `${hit.boat}号艇がスタート展示で${hit.course}コース`, url };
  throw new Error(`unknown kind: ${kind}`);
}

// 直前情報の条件で届く通知の予約（1分おきの Cron が daily のあとで呼ぶ）。返すのは数だけ（宛先の id は出さない）。
// ・ALERTS_ENABLED が "1" でなければ何もしない。今日のデータ（daily.js の dayData）か、条件をオンにした端末が無いときも読みに行かない。
// ・速報 LIVE_URL+'latest.json' の updated が前回（meta alerts_live）と同じなら終わり（fetch は1回）。違えば file を読む（fetch は最大2回）。
// ・日付が日本時間の今日でなければ終わり。pre[場コード2桁][R] を今日のデータの同じ jcd・rno のレースに合わせ、締切が今より後のものだけ判定する。
// ・当たった条件ごとに、その条件がオンの端末へ storeBook（キー <レースのキー>#ex など・src 'alert'・送る時刻は今）。送った札（sent）があれば入れない。
// ・お気に入りの予約（# なし）とはキーが別なので、両方残って両方届く。
// opts: { fetch, budgetMs, tick }（テスト用。ふだんは store.js が fetch だけ渡す）
export async function runAlerts(env, db, now, opts = {}) {
  const stat = { booked: 0, skipped: 0, sent: 0, kept: 0, races: 0 };
  if (!env || env.ALERTS_ENABLED !== '1') return { ...stat, off: true };
  const today = jstDate(now);
  const rows = await db.allAlerts();
  if (rows.length === 0) return { ...stat, noAlerts: true };
  const data = await dayData(db, today);
  if (!data) return { ...stat, noData: true };

  const base = String(env.LIVE_URL || LIVE_URL_DEFAULT);
  // サービスバインディング LIVE があればそれで読む（workers.dev 同士の fetch は Cloudflare のエラー 1042 で断られるため）。
  // 同じ URL の Request を env.LIVE.fetch に渡す。無いときだけ LIVE_URL を fetch する
  const raw = opts.fetch || ((...a) => fetch(...a));
  const viaLive = env.LIVE && typeof env.LIVE.fetch === 'function' ? (url, init) => env.LIVE.fetch(new Request(url, init)) : null;
  const f = withTimeout(viaLive || raw, FETCH_TIMEOUT_MS);
  const init = { headers: { 'User-Agent': UA, Accept: 'application/json' } };
  let live, stamp;
  try {
    const r1 = await f(base + 'latest.json', init);
    if (!r1.ok) { console.log(`速報を取れませんでした: ${r1.status}`); return { ...stat, error: r1.status }; }
    const latest = await r1.json();
    if (!latest || typeof latest !== 'object' || !latest.file || latest.updated === undefined) return { ...stat, error: 'shape' };
    if (String(latest.updated) === (await db.getMeta(META_LIVE))) return { ...stat, same: true };
    if (latest.date !== undefined && String(latest.date).replace(/\D/g, '') !== today) return { ...stat, notToday: true };
    const r2 = await f(base + String(latest.file), init);
    if (!r2.ok) { console.log(`速報の本体を取れませんでした: ${r2.status}`); return { ...stat, error: r2.status }; }
    live = await r2.json();
    stamp = String(latest.updated);
  } catch (e) { console.log('速報を取れませんでした（時間切れ・通信・形）'); return { ...stat, error: 'fetch' }; }
  if (!live || typeof live.pre !== 'object' || live.pre === null) return { ...stat, error: 'shape' };
  if (String(live.date).replace(/\D/g, '') !== today) return { ...stat, notToday: true };

  // 今日のデータのレースを 場コード2桁-R で引く（jcd は数値・"23"・"1" のどれでも2桁にそろえる）
  const byKey = new Map();
  for (const r of data.races) {
    if (r && r.jcd !== undefined && r.jcd !== null && r.jcd !== '' && !isNaN(+r.jcd)) byKey.set(`${String(+r.jcd).padStart(2, '0')}-${+r.rno}`, r);
  }
  // 当たったレース・条件の一覧（今の締切前のもの）
  const hits = [];
  for (const [jcd, byR] of Object.entries(live.pre)) {
    for (const [rno, pre] of Object.entries(byR || {})) {
      const race = byKey.get(`${String(+jcd).padStart(2, '0')}-${+rno}`);
      if (!race) continue;
      const t = deadline(String(data.date), race.dl);
      if (!Number.isFinite(t) || t <= now) continue;
      const j = judgeRace(pre);
      stat.races++;
      for (const kind of ['ex', 'tilt', 'mae', 'inn', 'c23', 'kado']) {
        if (!j[kind]) continue;
        const text = alertText(kind, race, j[kind]);
        const key = `${raceKey(race)}#${kind}`;
        if (!okBookText(key, text.title, text.body, text.url)) { stat.skipped++; continue; }
        hits.push({ kind, key, text, g: j[kind].gap !== undefined ? Math.round(j[kind].gap * 100) : 0 });
      }
    }
  }
  // 端末（id の昇順）ごとに入れる。時間の枠（既定15秒）か総数の上限（full）で途中になった updated は、済みにせず、
  // 最後に全部済んだ端末の id（meta alerts_cursor の after）を残して次の分に続ける（daily.js の cursor と同じ考え方。
  // 件数ではなく id で持つので、端末の増減・先頭のレースの締切が過ぎても、まだ済んでいない端末を読み飛ばさない）。
  // 端末の途中で止まったら、その端末は済みにしない（次の分に頭からやり直す。残っている予約は書きかえず、送った札は入れないので二重にならない）。
  // 1回の呼び出しで最初の1台は枠を見ずに最後まで入れる（枠が小さくても必ず進むように）。
  const cur = await db.getMeta(META_CURSOR);
  const after = cur && cur.stamp === stamp ? cur.after : '';
  const tick = opts.tick || Date.now;
  const began = tick();
  const budget = opts.budgetMs || BUDGET_MS;
  const todo = rows.filter((r) => r.id > after).sort((a, b) => (a.id < b.id ? -1 : 1));
  let stopped = false, last = after, doneDevices = 0;
  outer:
  for (const row of todo) {
    for (const h of hits) {
      if (!row[h.kind]) continue;
      if (h.kind === 'ex' && h.g < exThr(row.ex)) continue;   // 展示タイムはその端末が選んだ秒数以上だけ（2026/12/12）
      if ((h.kind === 'c23' || h.kind === 'kado') && h.g < row[h.kind]) continue;   // 3コース・カドの差も端末の秒数以上だけ
      if (doneDevices > 0 && tick() - began > budget) { stopped = true; stat.left = true; break outer; }
      if (await db.getBook(row.id, h.key)) { stat.kept++; continue; }   // 残っている予約は書きかえない（送信の一時失敗で at が延び続けないように）
      const st = await storeBook(db, { id: row.id, key: h.key, at: now, ...h.text, src: 'alert' }, now);
      if (st === 'full') { stopped = true; stat.full = true; stat.skipped++; break outer; }   // 総数の上限: 済みにせず次の分にもう一度
      if (st === 'ok') stat.booked++;
      else if (st === 'sent') stat.sent++;
      else stat.skipped++;   // too_many: その端末は上限なので飛ばす（ほかの端末は続ける。空きは次の updated で取り直す）
    }
    last = row.id; doneDevices++;
  }
  if (stopped) {
    await db.setMeta(META_CURSOR, { stamp, after: last });
    if (stat.booked > 0) console.log(`直前情報の通知の予約を作りました: ${stat.booked}件（続きは次の分）`);
    return stat;
  }
  await db.setMeta(META_LIVE, stamp);
  await db.setMeta(META_CURSOR, null);
  if (stat.booked > 0) console.log(`直前情報の通知の予約を作りました: ${stat.booked}件`);
  return stat;
}

// ---- 機力指数の通知（会員だけ）。PC が毎晩・朝に POST /admin/day で送る meta 'mi_days'（日付ごとの {"KRT-1":{"1":5.0}}）と今日の分を取り出した {date, mi:{"KRT-1":{"1":5.0,..}}} と
// 会員の印 meta 'mikeys'（今月・来月）を使う。予約のキーは <レースのキー>#mi・src 'mi'（毎朝の daily は src 'daily' だけを消すので触らない）----
const META_MI_DAYS = 'mi_days';        // { "YYYYMMDD": {"KRT-1":{"1":5.0}}, ... } 日付ごと（新しい2日分だけ）。予約は日本時間の今日の分で作る
const META_MI_KEYS = 'mikeys';
const META_MI_STAMP = 'mi_stamp';      // /admin/day が受けた時刻（ミリ秒の文字列）。変わったら全端末を作り直す
const META_MI_DONE = 'mi_done';        // 作り直しを終えた「mi_stamp|日付」
const META_MI_CURSOR = 'mi_cursor';    // 枠を過ぎた続きの位置 {stamp, after: 端末 id}

// 日本時間の今日の機力指数 {date, mi}（無ければ null）
async function miDayOf(db, today) {
  const days = await db.getMeta(META_MI_DAYS);
  return days && days[today] ? { date: today, mi: days[today] } : null;
}

// その端末（row.mi 以上の艇がいるレース）の予約の一覧を返す。day = mi_day、today = 今日の出走データ（dayData）。
// 日付が日本時間の今日・両方のデータの日付が合うときだけ。締切を過ぎたレースは作らない。at = 締切 − lead 分（過ぎていれば今）
export function miBookings(day, today, row, now) {
  if (!day || !today || !row || row.mi === null || row.mi === undefined) return [];
  if (!day.mi || typeof day.mi !== 'object') return [];
  const date = String(today.date);
  if (String(day.date) !== date || date !== jstDate(now) || !Array.isArray(today.races)) return [];
  const lead = Number.isFinite(+row.lead) ? +row.lead : 20;
  const out = [];
  for (const r of today.races) {
    if (!r || String(r.code || '').slice(0, 8) !== date) continue;
    const letters = String(r.code).slice(8, -2);
    const m = day.mi[`${letters}-${+r.rno}`];
    if (!m) continue;
    const t = deadline(date, r.dl);
    if (!Number.isFinite(t) || t <= now) continue;
    const lines = [];
    for (const [waku, v] of Object.entries(m).sort((a, b) => a[0] - b[0])) {
      if (typeof v !== 'number' || !(v >= row.mi)) continue;
      const e = (r.e || []).find((x) => +x.waku === +waku);
      const motor = e && e.motor !== undefined && e.motor !== null && e.motor !== '' ? `${e.motor}号機` : '';
      lines.push(`${waku}号艇 ${motor}（${v.toFixed(1)}）`.replace(' （', '（'));
    }
    if (lines.length === 0) continue;
    out.push({
      key: `${raceKey(r)}#mi`,
      at: Math.max(now, t - lead * 60 * 1000),
      title: `機力指数 ${r.venue}${r.rno}R 締切${r.dl}`,
      body: lines.join('\n'),
      url: `/race/#${letters}-${+r.rno}`,
    });
  }
  return out;
}

// その端末の src 'mi' の予約をそろえる。row は alerts の行（/alerts のあとは保存した行。全部0なら mi: null）。
// 会員でない（mi が無い・mk が今の会員の印に無い）なら全部消す。今日のデータか mi_day がまだ無いときは、作らず・今ある予約も消さない（{nodata:true}）。
// 返すのは数だけ
export async function rebuildMi(db, row, now) {
  const stat = { booked: 0, kept: 0, sent: 0, skipped: 0, removed: 0 };
  const keys = await db.getMeta(META_MI_KEYS);
  const member = row.mi !== null && row.mi !== undefined && !!row.mk && Array.isArray(keys) && keys.includes(row.mk);
  const want = new Set();
  if (member) {
    const day = await miDayOf(db, jstDate(now));
    const today = await dayData(db, jstDate(now));
    if (!day || !today || String(day.date) !== String(today.date)) return { ...stat, nodata: true };
    for (const b of miBookings(day, today, row, now)) {
      if (!okBookText(b.key, b.title, b.body, b.url)) { stat.skipped++; continue; }
      want.add(b.key);
      const st = await storeBook(db, { id: row.id, ...b, src: 'mi' }, now);
      if (st === 'ok') stat.booked++;
      else if (st === 'sent') stat.sent++;
      else { stat.skipped++; if (st === 'full') break; }
    }
  }
  for (const b of await db.listBooks(row.id)) {
    if (b.src === 'mi' && !want.has(b.key)) { await db.delBook(row.id, b.key); stat.removed++; }
  }
  return stat;
}

// 1分おきの Cron（runCron の最後）から。mi_stamp か日付が変わったら、機力指数を設定した端末（id の順）の #mi を作り直す。
// ・ALERTS_ENABLED が "1" でなければ何もしない。今日のデータか今日の分の機力指数が無ければ済みにしない（{nodata:true}）。
// ・時間の枠（既定15秒）を過ぎたら済んだ端末の id を meta mi_cursor に残して次の分に続ける（最初の1台は枠を見ずに入れる）。
// ・fetch はしない。返すのは数だけ（宛先の id は出さない）
export async function runMi(env, db, now, opts = {}) {
  const stat = { devices: 0, booked: 0, removed: 0, left: false };
  if (!env || env.ALERTS_ENABLED !== '1') return { ...stat, off: true };
  const base = await db.getMeta(META_MI_STAMP);
  if (!base) return { ...stat, same: true };
  const today = jstDate(now);
  const stamp = `${base}|${today}`;
  if ((await db.getMeta(META_MI_DONE)) === stamp) return { ...stat, same: true };
  const day = await miDayOf(db, today);
  const data = await dayData(db, today);
  if (!day || !data || String(day.date) !== today || String(data.date) !== today) return { ...stat, nodata: true };
  const cur = await db.getMeta(META_MI_CURSOR);
  const after = cur && cur.stamp === stamp ? cur.after : '';
  const tick = opts.tick || Date.now;
  const began = tick();
  const budget = opts.budgetMs || BUDGET_MS;
  const rows = (await db.allAlerts()).filter((r) => r.mi !== null && r.mi !== undefined && r.id > after).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const row of rows) {
    if (stat.devices > 0 && tick() - began > budget) { stat.left = true; break; }
    const s = await rebuildMi(db, row, now);
    stat.booked += s.booked; stat.removed += s.removed; stat.devices++;
    await db.setMeta(META_MI_CURSOR, { stamp, after: row.id });
  }
  if (stat.left) { console.log('機力指数の予約づくりが時間の枠を過ぎました。次の分に続けます'); return stat; }
  await db.setMeta(META_MI_DONE, stamp);
  await db.setMeta(META_MI_CURSOR, null);
  if (stat.booked > 0) console.log(`機力指数の通知の予約を作りました: ${stat.booked}件（${stat.devices}台）`);
  return stat;
}
