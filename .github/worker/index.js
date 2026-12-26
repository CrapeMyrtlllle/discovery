// 中身の版（index.js 以外の .js）: eaba7c800296e2e3
// 速報の取得（Cloudflare Workers・2026-12-01〜）。設計: docs\superpowers\specs\2026-12-01-live-workers-design.md
// 元は AI作業場\自動化スクリプト\cf\live-worker\index.js。Pages リポジトリの .github/worker/ に置くと自動で送られる。
//
// 段1（いま）: 土台（1分おきの Cron・Durable Object の置き場所・/live/ の配信）＋直前オッズ。
//   オッズの取り方は live\live_odds.py の速報サイトの部分と同じ（締切前 bc_smt_od3・締切後 bc_kakutei_od3。R は2桁）。
//   締切の時刻は、段2で競走成績をこちらへ移すまでは、Actions が置く live-data の results_今日.json から読む。
// 配信: GET /live/<ファイル名>（CORS あり・キャッシュなし）。ファイル名と中身は Actions の live/ と同じ形。
//   GET /status … 最後に動いた時刻と結果（見張り・確かめ用）
// ページの文字に速報サイトの名前は出さない（ここはコメントだけ）。

import { build, preFast, resultFast, unfinished } from './results.js';
import { health, discord } from './notify.js';
import { pv } from './pv.js';   // コラムの読まれた回数(2026/12/05。別の箱 'pv' で数える)
// import { alerts } from './alerts.js';   // 直前情報の通知は不採用(2026/12/03)

const BC = 'https://race.' + ['boat', 'cast'].join('') + '.jp';
const UA = { 'User-Agent': 'Mozilla/5.0 (Discovery live odds; discovery-kyotei.com)', Referer: BC + '/' };
const RAW = 'https://raw.githubusercontent.com/CrapeMyrtlllle/discovery/live-data/live/';
const WAIT = 700;          // 1件ごとの間(ミリ秒)
const WINDOW = 25;         // 締切の何分前から取るか
const NEAR = 6;            // 締切のこの分数前からは毎回
const EVERY_FAR = 290;     // それより前は何秒に1回
const MAX_PER_RUN = 40;    // 1回に取る上限
const HOURS = [7, 24];     // 日本時間 7時〜24時前だけ動く
const LATE = 23;           // この時からは、結果がまだのレースがあるときだけ、結果だけを取る(締切22:50 の12R用。通知・オッズは動かさない。2026/12/26)
const FULL_EVERY = 180;    // 競走成績の全体の取得の間隔(秒)。そのあいだの回は直前情報と、結果待ちのレースだけ(resultFast。2026/12/23)

// 120通り(1-2-3 … 6-5-4)
const ORDER = [];
for (let i = 1; i <= 6; i++) for (let j = 1; j <= 6; j++) for (let k = 1; k <= 6; k++) if (i !== j && j !== k && i !== k) ORDER.push(`${i}-${j}-${k}`);
const POS = Object.fromEntries(ORDER.map((k, i) => [k, i]));

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 日本時間の部品
function jst(d = new Date()) {
  const t = new Date(d.getTime() + 9 * 3600e3);
  const p = n => String(n).padStart(2, '0');
  const Y = t.getUTCFullYear(), M = p(t.getUTCMonth() + 1), D = p(t.getUTCDate()), h = p(t.getUTCHours()), m = p(t.getUTCMinutes()), s = p(t.getUTCSeconds());
  return { ymd: `${Y}${M}${D}`, hm: `${h}:${m}`, stamp: `${Y}-${M}-${D} ${h}:${m}:${s}`, hour: +h, ms: d.getTime(),
    min: +h * 60 + +m, iso: `${Y}-${M}-${D}T${h}:${m}:${s}+09:00` };
}

// 速報サイトから1件取る(live_results.py の get と同じ: 0.7秒あける・403/404 とエラーページは null・通信の失敗は3回まで)
function makeGet(stats) {
  let last = 0;
  return async path => {
    for (let a = 0; a < 3; a++) {
      const w = WAIT - (Date.now() - last);
      if (w > 0) await sleep(w);
      last = Date.now();
      stats.req++;
      try {
        const r = await fetch(BC + path, { headers: UA, cf: { cacheTtl: 0 } });
        if (r.status === 403 || r.status === 404) return null;
        if (r.ok) {
          const body = await r.text();
          const t = body.trimStart().toLowerCase();
          return (t.startsWith('<!doctype') || t.startsWith('<html')) ? null : body;
        }
      } catch (e) { /* 取り直す */ }
      await sleep(5000);
    }
    return null;
  };
}
// その日の HH:MM(日本時間)を時刻(ミリ秒)に
const atJst = (ymd, hm) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8), +hm.slice(0, 2) - 9, +hm.slice(3, 5));

// ---------- オッズ ----------
// bc_*_od3 の中身 → 120個(発売中でなければ null)。1行目「data=」、2行目 状態(1＝発売中)、3〜8行目 1着が1〜6号艇。
// 各行は「選手名<TAB>オッズ×20<TAB>0×5」。20個は2着の小さい順→3着の小さい順(1着の艇は除く)
function parseOdds(text) {
  const L = text.replace(/\r/g, '').split('\n');
  if (L.length < 8 || !L[0].startsWith('data=') || L[1].trim() !== '1') return null;
  const o = new Array(120).fill(null);
  let got = 0;
  for (let i = 1; i <= 6; i++) {
    const cols = L[1 + i].split('\t').slice(1, 21);
    const pairs = [];
    for (let j = 1; j <= 6; j++) for (let k = 1; k <= 6; k++) if (j !== i && k !== i && j !== k) pairs.push([j, k]);
    pairs.forEach(([j, k], n) => { const x = parseFloat(cols[n]); if (x > 0) { o[POS[`${i}-${j}-${k}`]] = x; got++; } });
  }
  return got ? o : null;
}
async function fetchBc(path) {
  const r = await fetch(BC + path, { headers: UA, cf: { cacheTtl: 0 } });
  if (r.status === 403 || r.status === 404) return null;   // 締切後・まだ無い
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

export class LiveStore {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.busy = 0; }
  async getFile(name) { return (await this.ctx.storage.get('f:' + name)) || null; }
  async putFile(name, text) { await this.ctx.storage.put('f:' + name, text); }

  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/tick') return new Response(JSON.stringify(await this.tick()), { headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/status') return new Response((await this.ctx.storage.get('status')) || '{}', { headers: { 'content-type': 'application/json' } });
    if (u.pathname.startsWith('/pv/')) return pv(this.ctx.storage, u);
    const m =u.pathname.match(/^\/live\/([A-Za-z0-9_.-]+)$/);
    if (!m) return new Response('not found', { status: 404 });
    const t = await this.getFile(m[1]);
    return t == null ? new Response('not found', { status: 404 }) : new Response(t, { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }

  async tick() {
    const now = jst();
    if (this.busy && now.ms - this.busy < 4 * 60e3) return { skip: '前の回がまだ動いている' };
    this.busy = now.ms;
    const st = { at: now.stamp, results: null, odds: null, health: null, discord: null, alerts: null, send: String(this.env.SEND || '0'), err: null };
    const errs = [];
    if (now.hour >= LATE) {
      try {
        const data = JSON.parse((await this.getFile(`results_${now.ymd}.json`)) || 'null');
        if (!unfinished(data)) return { skip: '今日の結果はそろっている' };
        const was = JSON.parse((await this.ctx.storage.get('status')) || '{}');
        let results = null, err = null;
        try { results = await this.results_tick(now); } catch (e) { err = '速報: ' + String(e && e.message || e); }
        const out = { ...was, at: now.stamp, results, err };
        await this.ctx.storage.put('status', JSON.stringify(out));
        return out;
      } finally { this.busy = 0; }
    }
    const step = async (k, lab, fn) => { try { st[k] = await fn(); } catch (e) { errs.push(lab + ': ' + String(e && e.message || e)); } };
    try {
      await step('results', '速報', () => this.results_tick(now));
      await step('odds', 'オッズ', () => this.odds(now));
      // 段4: 見張り役・Discord の送る係(env.SEND が "1" になるまでは練習モード。notify.js)
      const ns = JSON.parse((await this.ctx.storage.get('notify')) || '{}');
      // 本番モード(SEND=1)にした最初の回だけ、GitHub Actions 側の送った記録(discord_sent.json)と見張りの記録(health_state.json)を
      // live-data から引き継ぐ(すでに送ったものを送り直さない)。練習モードの記録は捨てる
      if (String(this.env.SEND || '') === '1' && !ns.imported) {
        const rd = async n => { try { const r = await fetch(RAW + n + `?t=${Date.now()}`); return r.ok ? r.json() : null; } catch (e) { return null; } };
        const ds = await rd('discord_sent.json'), hs = await rd('health_state.json');
        if (ds) { ns.discord = ds; ns.health = hs || {}; ns.shadow = []; ns.imported = now.stamp; }
      }
      if (String(this.env.SEND || '') === '1' && !ns.imported) {
        errs.push('通知: Actions 側の送った記録を読めないので、見張りと Discord は次の回にもう一度');
        return st;   // finally で busy を戻す(状態は下で書かないので status は前のまま)
      }
      await step('health', '見張り', async () => {
        const res = JSON.parse((await this.getFile(`results_${now.ymd}.json`)) || 'null');
        const latest = JSON.parse((await this.getFile('latest.json')) || 'null');
        await health(this.env, ns, now, res, latest, atJst);
        // live_health.py の live/health_state.json と同じ形で置く(PC の health_watch.py が読んで二重に送らない)
        await this.putFile('health_state.json', JSON.stringify(ns.health || {}));
        return ns.health || {};
      });
      await step('discord', 'Discord', async () => {
        ns.discord = ns.discord || {};
        return discord(this.env, ns.discord, now, async d => JSON.parse((await this.getFile(`results_${d}.json`)) || 'null'));
      });
      // 直前情報の通知(alerts.js)は 2026/12/03 に不採用。送らない(マイページからも外した)。戻すときは下の行を戻す
      // await step('alerts', '直前通知', async () => { ns.alerts = ns.alerts || {}; return alerts(this.env, ns.alerts, now, JSON.parse((await this.getFile(`results_${now.ymd}.json`)) || 'null')); });
      st.shadow = (ns.shadow || []).concat(((ns.discord || {}).shadow) || []).slice(-20);
      await this.ctx.storage.put('notify', JSON.stringify(ns));
    } finally { this.busy = 0; }
    st.err = errs.join(' / ') || null;
    await this.ctx.storage.put('status', JSON.stringify(st));
    return st;
  }

  // 段2: 競走成績・払戻・水面気象・直前情報・オリ展(live_loop.sh と同じ: 3分に1回は全体、そのあいだは直前情報だけ)
  async results_tick(now) {
    const ymd = now.ymd, name = `results_${ymd}.json`;
    const stats = { req: 0 }, get = makeGet(stats);
    let prev = null;
    try { prev = JSON.parse((await this.getFile(name)) || 'null'); } catch (e) { prev = null; }
    const lastFull = (await this.ctx.storage.get('lastFull')) || 0;
    if (!prev || now.ms - lastFull >= FULL_EVERY * 1000) {
      await this.ctx.storage.put('lastFull', now.ms);
      const before = prev ? JSON.stringify({ ...prev, updated: null }) : '';
      const { data } = await build(get, ymd, prev ? JSON.parse(JSON.stringify(prev)) : null, now);
      if (!Object.keys(data.venues || {}).length) return `全体: 開催一覧が取れない(${stats.req}件)`;
      if (JSON.stringify({ ...data, updated: null }) === before) return `全体: 新しい結果なし(${stats.req}件)`;
      await this.writeResults(data, now);
      const done = Object.values(data.venues).reduce((a, v) => a + Object.values(v.races || {}).filter(r => r.status).length, 0);
      return `全体: ${Object.keys(data.venues).length}場・結果 ${done}レース(${stats.req}件)`;
    }
    // 結果を先に(直前情報で時間を使っても、結果が遅れないように)。片方が失敗しても、もう片方は載せる
    let fin = 0, got = 0, err = null;
    try { fin = await resultFast(get, prev, now); if (fin) await this.writeResults(prev, now); } catch (e) { err = e; }
    got = await preFast(get, prev, now);
    if (got) await this.writeResults(prev, now);
    if (err) throw err;
    return `直前情報と結果待ち: 直前 ${got}・結果 ${fin}レース更新(${stats.req}件)`;
  }
  async writeResults(data, now) {
    const name = `results_${data.date}.json`;
    await this.putFile(name, JSON.stringify(data));
    await this.putFile('latest.json', JSON.stringify({ date: data.date, updated: data.updated, file: name }));
    // 7日より古い速報は消す・前の日のファイルからはオリ展を消す(当日分だけ)
    const limit = jst(new Date(atJst(data.date, '12:00') - 7 * 86400e3)).ymd;
    const list = await this.ctx.storage.list({ prefix: 'f:results_' });
    for (const [k, v] of list) {
      const d = k.slice(10, 18);
      if (d < limit) await this.ctx.storage.delete(k);
      else if (d !== now.ymd && k !== 'f:' + name && v.includes('"ori"')) {
        const old = JSON.parse(v); delete old.ori; await this.ctx.storage.put(k, JSON.stringify(old));
      }
    }
  }

  // 締切の時刻: 自分の置き場所の results_今日.json(まだ無ければ Actions が置く live-data のもの)
  async results(ymd) {
    const own = await this.getFile(`results_${ymd}.json`);
    if (own) return JSON.parse(own);
    const r = await fetch(RAW + `results_${ymd}.json?t=${Date.now()}`, { cf: { cacheTtl: 0 } });
    return r.ok ? r.json() : null;
  }

  async odds(now) {
    const ymd = now.ymd, fname = `odds_${ymd}.json`;
    const res = await this.results(ymd);
    if (!res || String(res.date) !== ymd) return '今日の速報(締切の時刻)がまだ無い';
    let prev = {};
    try { prev = JSON.parse((await this.getFile(fname)) || '{}'); } catch (e) { prev = {}; }
    const cur = (prev.date === ymd && prev.v) || {}, names = (prev.date === ymd && prev.n) || {};
    const jobs = [], fin = [];
    for (const [jo, v] of Object.entries(res.venues || {})) {
      if (v.name) names[jo] = v.name;
      (v.deadlines || []).forEach((p, i) => {
        const rno = String(i + 1), last = (cur[jo] || {})[rno] || {};
        if (last.fin) return;                              // 確定オッズを取ったレースはもう取らない
        if (p === '確定') { fin.push([jo, rno, last.p || '']); return; }
        if (!(typeof p === 'string' && /^\d\d:\d\d$/.test(p))) return;   // 中止など
        const left = (atJst(ymd, p) - now.ms) / 60e3;
        if (left < -1) { fin.push([jo, rno, p]); return; }
        if (left > WINDOW) return;
        if (left > NEAR && last.bc_at && (now.ms / 1000 - last.bc_at) < EVERY_FAR) return;
        jobs.push([left, jo, rno, p]);
      });
    }
    jobs.sort((a, b) => a[0] - b[0]);
    const todo = jobs.map(([, jo, rno, p]) => ['smt', jo, rno, p]).concat(fin.map(([jo, rno, p]) => ['kakutei', jo, rno, p])).slice(0, MAX_PER_RUN);
    let got = 0, histCh = false;
    const hname = `odds_hist_${ymd}.json`;
    let hist = {};
    try { const h = JSON.parse((await this.getFile(hname)) || '{}'); if (h.date === ymd) hist = h.v || {}; } catch (e) { hist = {}; }
    for (let n = 0; n < todo.length; n++) {
      const [kind, jo, rno, p] = todo[n];
      if (n) await sleep(WAIT);
      let text = null;
      try { text = await fetchBc(`/txt/${jo}/bc_${kind}_od3_${ymd}_${jo}_${String(rno).padStart(2, '0')}.txt`); } catch (e) { continue; }
      const o = text && parseOdds(text);
      if (!o) continue;
      const t = jst();
      const rec = { t: t.hm, ts: t.stamp, p, o, bc_at: Math.floor(t.ms / 1000) };
      if (kind === 'kakutei') Object.assign(rec, { k: '確定オッズ', fin: 1 });
      else {
        const left = (atJst(ymd, p) - t.ms) / 60e3, mins = Math.max(0, Math.round(left));
        rec.k = mins ? `締切${mins}分前` : '締切直前';
        // 分析用の時点(締切20分前・10分前。muse と同じ名前)。それぞれ ±3分のうち名前にいちばん近いものを残す(2026/12/01)
        for (const b of [20, 10]) {
          const old = ((hist[jo] || {})[rno] || {})[b];
          if (Math.abs(left - b) <= 3 && (!old || Math.abs(left - b) < Math.abs(old.m - b))) {
            ((hist[jo] = hist[jo] || {})[rno] = hist[jo][rno] || {})[b] = { m: Math.round(left * 10) / 10, ts: rec.ts, p, o };
            histCh = true;
          }
        }
      }
      (cur[jo] = cur[jo] || {})[rno] = rec;
      got++;
    }
    if (histCh) await this.putFile(hname, JSON.stringify({ date: ymd, v: hist }));
    if (!got) return `取るものなし(締切前 ${jobs.length}・確定 ${fin.length})`;
    const stamp = jst().stamp;
    await this.putFile(fname, JSON.stringify({ date: ymd, updated: stamp, src: prev.src || '', n: names, v: cur }));
    await this.putFile('odds_latest.json', JSON.stringify({ date: ymd, updated: stamp, file: fname }));
    // 7日より古い分は消す(PC の import_odds_live.py が夜に取り込むので、PC が切れていた日の分も数日は残す。2026/12/01)
    const limit = jst(new Date(atJst(ymd, '12:00') - 7 * 86400e3)).ymd;
    for (const k of (await this.ctx.storage.list({ prefix: 'f:odds_' })).keys()) {
      const m = k.match(/_(\d{8})\.json$/);
      if (m && m[1] < limit) await this.ctx.storage.delete(k);
    }
    return `取った ${got}件(締切前 ${jobs.length}・確定 ${fin.length})`;
  }
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const stub = env => env.STORE.get(env.STORE.idFromName('main'));

export default {
  async scheduled(event, env, ctx) {
    const h = jst().hour;
    if (h < HOURS[0] || h >= HOURS[1]) return;
    ctx.waitUntil(stub(env).fetch('https://store/tick'));
  },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET' } });
    // 送った版(live-worker.yml が送るときに中身のハッシュを VERSION に入れる。同じなら送り直さない)
    if (u.pathname === '/version') return new Response(String(env.VERSION || ''), { headers: CORS });
    // コラムの読まれた回数(pv.js)。速報の箱 'main' とは別の箱で数える
    if (req.method === 'GET' && (u.pathname === '/pv/hit' || u.pathname === '/pv/top')) {
      const r = await env.STORE.get(env.STORE.idFromName('pv')).fetch('https://store' + u.pathname + u.search);
      const h = new Headers(r.headers);
      Object.entries(CORS).forEach(([k, v]) => h.set(k, v));
      if (u.pathname === '/pv/top') h.set('Cache-Control', 'public, max-age=300');   // 5分はキャッシュでよい
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (req.method !== 'GET' || !(u.pathname.startsWith('/live/') || u.pathname === '/status')) return new Response('not found', { status: 404, headers: CORS });
    const r = await stub(env).fetch('https://store' + u.pathname);
    const h = new Headers(r.headers);
    Object.entries(CORS).forEach(([k, v]) => h.set(k, v));
    return new Response(r.body, { status: r.status, headers: h });
  },
};
