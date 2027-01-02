// 直前情報の通知（マイページの「直前情報の通知」。2026-12-03）。
// 速報で取った直前情報(data.pre)・オリ展(data.ori)を見て、条件に当たったレースを条件ごとの共通チャンネル(ntfy)に1回だけ送る。
// 利用者の情報は何も持たない(受け取る人は ntfy アプリでチャンネルを登録するだけ)。
// チャンネル名と条件の文は マイページ(my_template.html の ALERTS)とそろえる。
// 送るのは締切前のレースだけ(締切を過ぎてから当たったものは送らない)。ページの文字に速報サイトの名前は出さない。
import { JO_NAME } from './results.js';

const SITE = 'https://discovery-kyotei.com/today/';
const EDOGAWA = '03';

// 条件(key・チャンネル・題)。判定は下の CHECK。数字の定義を変えたらマイページの説明もそろえる
export const ALERTS = [
  { key: 'tenji', topic: 'dkyotei-chokuzen-tenji-x7q', title: '展示タイム' },
  { key: 'tilt', topic: 'dkyotei-chokuzen-tilt-x7q', title: 'チルト' },
  { key: 'st', topic: 'dkyotei-chokuzen-st-x7q', title: '展示ST' },
  { key: 'ori', topic: 'dkyotei-chokuzen-ori-x7q', title: '展示1位＝オリ展1位' },
];

const num = s => { const x = parseFloat(String(s ?? '').replace('+', '')); return Number.isFinite(x) ? x : null; };
const f2 = x => x.toFixed(2);
const nmOf = (p, b) => String((p.nm || {})[b] || '').replace(/\s+/g, '');
const who = (p, b) => `${b}号艇${nmOf(p, b) ? ' ' + nmOf(p, b) : ''}`;
// いちばん小さい値が1艇だけのとき、その艇と2番目との差。同じ値が並ぶときは null
function soleMin(vals) {
  const xs = Object.entries(vals).filter(([, v]) => v != null).sort((a, b) => a[1] - b[1]);
  if (xs.length < 2 || xs[0][1] === xs[1][1]) return null;
  return { b: xs[0][0], v: xs[0][1], gap: Math.round((xs[1][1] - xs[0][1]) * 100) / 100, n: xs.length };
}

// 1レースぶんの判定。返すのは {key: [本文の行, …]}(当たらない条件は入れない)
export function check(jo, p, o) {
  const out = {};
  p = p || {};
  const ex = p.ex || {};
  // 展示タイム: 2〜6号艇で、すぐ内側の艇(1つ小さい号艇)より展示タイムが0.08秒以上速い
  const t = [];
  for (let b = 2; b <= 6; b++) {
    const me = num(ex[b]), inner = num(ex[b - 1]);
    if (me == null || inner == null) continue;
    const d = Math.round((inner - me) * 100) / 100;
    if (d >= 0.08) t.push(`${who(p, b)}　展示 ${ex[b]}（${b - 1}号艇 ${ex[b - 1]} より ${f2(d)} 速い）`);
  }
  if (t.length) out.tenji = t;
  // チルト: +1.0度以上(江戸川だけ +2.0度以上)
  const lim = jo === EDOGAWA ? 2.0 : 1.0, tl = [];
  for (let b = 1; b <= 6; b++) {
    const v = num((p.tilt || {})[b]);
    if (v != null && v >= lim) tl.push(`${who(p, b)}　チルト ${(p.tilt || {})[b]}`);
  }
  if (tl.length) out.tilt = tl;
  // 展示ST: 6艇そろっていて、いちばん速い艇が1艇だけ、2番目より0.05秒以上速い(フライング・出遅れの艇は比べない)
  const sst = p.sst || [];
  if (sst.length === 6) {
    const v = {};
    for (const [b, s, fl] of sst) if (!fl && /^\d*\.\d+$/.test(s)) v[b] = parseFloat(s);
    const m = soleMin(v);
    if (m && m.n >= 5 && m.gap >= 0.05) out.st = [`${who(p, m.b)}　展示ST ${f2(m.v).replace(/^0/, '')}（2番目より ${f2(m.gap)} 速い）`];
  }
  // 展示1位＝オリ展1位: 展示タイムの単独1位と、オリ展の一周タイムの単独1位が同じ艇(6艇そろったとき。一周の無い場は出さない)
  const ci = o && Array.isArray(o.c) ? o.c.indexOf('一周') : -1;
  if (ci >= 0 && Object.keys(ex).length === 6 && Object.keys(o.v || {}).length === 6) {
    const a = soleMin(Object.fromEntries(Object.entries(ex).map(([b, x]) => [b, num(x)])));
    const r = soleMin(Object.fromEntries(Object.entries(o.v).map(([b, x]) => [b, num(x[ci])])));
    if (a && r && a.b === r.b) out.ori = [`${who(p, a.b)}　展示 ${ex[a.b]}・一周 ${o.v[a.b][ci]}（どちらも1位）`];
  }
  return out;
}

const hmToMin = hm => +hm.slice(0, 2) * 60 + +hm.slice(3, 5);

// その日のデータから、まだ送っていない・締切前の当たりを集める。sent は {"場-R-条件": 1}
export function pending(data, nowMin, sent) {
  const list = [];
  for (const [jo, ve] of Object.entries((data && data.venues) || {})) {
    const pre = ((data.pre || {})[jo]) || {}, ori = ((data.ori || {})[jo]) || {};
    (ve.deadlines || []).forEach((dl, i) => {
      const rno = String(i + 1);
      if (!(typeof dl === 'string' && /^\d\d:\d\d$/.test(dl))) return;   // 確定・中止
      if (hmToMin(dl) - nowMin < 0) return;                             // 締切を過ぎた
      if (((ve.races || {})[rno] || {}).status) return;
      const hit = check(jo, pre[rno], ori[rno]);
      for (const [key, lines] of Object.entries(hit)) {
        const id = `${jo}-${rno}-${key}`;
        if (!sent[id]) list.push({ id, jo, rno, dl, key, lines, name: ve.name || JO_NAME[jo] || jo });
      }
    });
  }
  return list;
}

// 送る係。st は通知の状態(ns.alerts = {date, sent})。live でなければ(練習モード)送ったつもりで記録だけ
export async function alerts(env, st, now, data) {
  if (!data || String(data.date) !== now.ymd) return '今日の速報がまだ無い';
  if (st.date !== now.ymd) { st.date = now.ymd; st.sent = {}; }
  const live = String(env.SEND || '') === '1';
  const todo = pending(data, now.min, st.sent);
  let n = 0;
  for (const a of todo.slice(0, 20)) {
    const al = ALERTS.find(x => x.key === a.key);
    const title = `${a.name}${a.rno}R　${al.title}（締切 ${a.dl}）`;
    const message = a.lines.join('\n');
    if (live) {
      try {
        const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topic: al.topic, title, message, priority: 4, tags: ['speedboat'], click: SITE }) });
        if (!r.ok) continue;
      } catch (e) { continue; }
    } else {
      (st.shadow = st.shadow || []).push(`${al.key} ${title}`); st.shadow = st.shadow.slice(-30);
    }
    st.sent[a.id] = now.hm; n++;
  }
  return n ? `送った ${n}件${live ? '' : '(練習)'}` : '当たりなし';
}
