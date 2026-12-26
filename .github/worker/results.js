// 競走成績の速報・払戻・水面気象・直前情報・オリ展（段2。2026-12-01）。
// live\live_results.py と live\live_pre_fast.py をそのまま JavaScript に移したもの。読み方・取りに行く条件・数字の定義は同じ。
// （Python 側の説明が正。直したら両方そろえる。数字の照合は live_results.py --check）

export const JO_NAME = {
  '01': '桐生', '02': '戸田', '03': '江戸川', '04': '平和島', '05': '多摩川', '06': '浜名湖',
  '07': '蒲郡', '08': '常滑', '09': '津', '10': '三国', '11': 'びわこ', '12': '住之江',
  '13': '尼崎', '14': '鳴門', '15': '丸亀', '16': '児島', '17': '宮島', '18': '徳山',
  '19': '下関', '20': '若松', '21': '芦屋', '22': '福岡', '23': '唐津', '24': '大村',
};
const WEATHER = { '晴れ': '晴', 'くもり': '曇り', '曇': '曇り' };
const SUI_WEATHER = { 1: '晴', 2: '曇り', 3: '雨', 4: '雪', 5: '台風', 6: '霧' };
const ORI_KUKAN = { '一周': '一周', '半周ラップ': '半周', '半周': '半周', 'まわり足': 'まわり足', '周り足': 'まわり足', '直線': '直線' };
const NO_ORITEN = new Set(['03']);   // 江戸川はオリ展のファイルが無い
export const PRE_BEFORE = 25;        // 締切のこの分数前から直前情報を取りに行く

const nfkc = s => String(s ?? '').normalize('NFKC').trim();
const isDigit = s => /^\d+$/.test(s);
const yen = s => { const t = String(s ?? '').replace(/[^\d]/g, ''); return t ? parseInt(t, 10) : null; };
function linesOf(text) {
  let L = String(text ?? '').split('\n').map(x => x.replace(/\r$/, ''));
  if (L.length && L[0].startsWith('data=')) L = L.slice(1);
  return L;
}
// Python の rstrip/strip と同じ(空白・タブ・改行)
const strip = s => String(s ?? '').trim();

export function parseRc1(text) {
  const out = {};
  for (const ln of linesOf(text)) {
    const f = ln.split('\t');
    const m = f.length ? strip(f[0]).match(/^(\d+)R$/) : null;
    if (m && f.length > 4 && f.slice(1, 5).some(x => strip(x))) out[+m[1]] = true;
  }
  return out;
}
export function parseSt(s) {
  s = nfkc(s).replace(/ /g, '');
  if (!s) return '';
  const m = s.match(/^([FL]?)(\d*)\.(\d+)$/);
  return m ? `${m[1]}${m[2] || '0'}.${m[3]}` : s;
}
export function parseRs1(text) {
  const L = linesOf(text);
  if (L.length < 15) return null;
  const order = [];
  for (const ln of L.slice(1, 7)) {
    const f = ln.split('\t');
    if (f.length < 3) return null;
    const b = nfkc(f[1]);
    order.push([nfkc(f[0]), isDigit(b) ? parseInt(b, 10) : b, strip(f[2]), f.length > 3 ? nfkc(f[3]) : '']);
  }
  const st = {}, course = [];
  let kimarite = '';
  for (const ln of L.slice(7, 13)) {
    const f = ln.split('\t');
    if (!f.length || !isDigit(nfkc(f[0]))) continue;
    course.push(parseInt(nfkc(f[0]), 10));
    st[nfkc(f[0])] = parseSt(f.length > 1 ? f[1] : '');
    if (f.length > 3 && nfkc(f[3])) kimarite = nfkc(f[3]).replace(/ /g, '');
  }
  const w = L.length > 14 ? L[14].split('\t').map(nfkc) : [];
  let weather = (w[0] || '').replace(/ /g, '');
  weather = WEATHER[weather] || weather;
  const wind = w.length > 1 ? w[1].replace(/[^\d.]/g, '') : '';
  const wave = w.length > 2 ? w[2].replace(/[^\d.]/g, '') : '';
  const wind_dir = (w[3] || '').replace(/ /g, '');
  return {
    status_rs1: nfkc(L[0]), order, st, course, kimarite, weather,
    wind: isDigit(wind) ? parseInt(wind, 10) : wind, wave: isDigit(wave) ? parseInt(wave, 10) : wave, wind_dir,
  };
}
export function parseTkz(text) {
  const L = linesOf(text).map(x => x.replace(/\r$/, ''));
  const rows = L.length >= 7 ? L.slice(1, 7).map(x => x.split('\t')) : [];
  if (rows.length < 6) return null;
  const out = { nm: {}, ex: {}, wt: {}, adj: {}, tilt: {}, sst: [] };
  rows.forEach((f, i) => {
    const k = String(i + 1);
    const nm = strip(f[0] || '').replace(/[\s　]+/g, ' ');
    if (nm) out.nm[k] = nm;
    const ex = f.length > 1 ? nfkc(f[1]) : '';
    if (/^\d\.\d\d$/.test(ex)) out.ex[k] = ex;
    const wt = f.length > 4 ? nfkc(f[4]) : '';
    if (/^\d+(\.\d)?$/.test(wt)) out.wt[k] = parseFloat(wt);
    const adj = f.length > 3 ? nfkc(f[3]) : '';
    if (isDigit(adj) && parseInt(adj, 10) > 0) out.adj[k] = parseInt(adj, 10) / 10;
    const tl = f.length > 6 ? nfkc(f[6]).replace(/ /g, '') : '';
    if (/^[+-]?\d+(\.\d)?$/.test(tl)) out.tilt[k] = tl;
  });
  const last = L.length > 7 ? L[7].split('\t').map(nfkc) : [];
  for (let i = 0; i < last.length - 1; i += 3) {
    const b = last[i], s = i + 1 < last.length ? last[i + 1] : '';
    if (isDigit(b) && s) out.sst.push([parseInt(b, 10), parseSt(s), strip(i + 2 < last.length ? last[i + 2] : '')]);
  }
  return Object.keys(out.ex).length ? out : null;
}
export function parseOriten(text) {
  const L = linesOf(text);
  if (L.length < 3) return null;
  const cols = L[1].split('\t').map(h => nfkc(h).replace(/ /g, '')).map(h => ORI_KUKAN[h] || h);
  let v = {};
  for (const ln of L.slice(2)) {
    const c = ln.split('\t').map(strip);
    if (c.length < 2 || !/^[1-6]$/.test(nfkc(c[0]))) continue;
    let vals = c.slice(2, 2 + cols.length).map(nfkc);
    vals = vals.map(x => (!x || /^[-.]+$/.test(x)) ? '' : x);
    if (vals.some(Boolean)) v[nfkc(c[0])] = vals;
  }
  const keep = cols.map((h, i) => i).filter(i => cols[i] && Object.values(v).some(x => i < x.length && x[i]));
  if (!keep.length) return null;
  const out = { c: keep.map(i => cols[i]), v: {} };
  for (const [k, x] of Object.entries(v)) out.v[k] = keep.map(i => i < x.length ? x[i] : '');
  return out;
}
export function parseSui(text) {
  const L = text ? linesOf(text) : [];
  const f = text && L.length ? L[0].split('\t').map(strip) : [];
  if (f.length < 7 || !/^\d{4}$/.test(f[0])) return null;
  const num = s => /^[+-]?\d+(\.\d+)?$/.test(s || '') ? parseFloat(s.replace('+', '')) : null;
  const wd = f[3].replace(/　/g, ' ');
  const m = wd.match(/^\s*([^(（\s]*)\s*[(（]?([^)）]*)[)）]?/);
  return {
    time: `${f[0].slice(0, 2)}:${f[0].slice(2)}`, weather: SUI_WEATHER[f[1]] || '', wave: num(f[2]),
    wind_dir: strip(m ? m[1] : ''), wind_type: strip(m ? m[2] : ''), wind: num(f[4]), temp: num(f[5]), water: num(f[6]),
  };
}
export const preComplete = p => !!(p && Object.keys(p.ex || {}).length === 6 && (p.sst || []).length === 6);

function blocksOf(text) {
  const out = []; let cur = [];
  for (const ln of linesOf(text)) {
    if (strip(ln)) cur.push(ln.split('\t'));
    else if (cur.length) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}
export function parseRs2(text) {
  const B = blocksOf(text);
  if (!B.length) return null;
  const head = B[0][0].map(nfkc);
  const status = head[0] || '';
  const rest = [B[0].slice(1)].concat(B.slice(1));
  const pay = { '2t': [], '2f': [], '3t': [], '3f': [], kaku: [], tan: [], fuku: [] };
  const rows = (block, n, sep) => {
    const out = [];
    for (const f of block) {
      const nums = f.map(strip).filter(Boolean);
      const i = nums.indexOf('円');
      if (i < 0) continue;
      const combo = nums.slice(0, i - 1).map(nfkc).filter(isDigit).slice(0, n).join(sep);
      const amount = yen(nums[i - 1]);
      const pop = nums.length > i + 1 ? yen(nums[i + 1]) : null;
      if (combo) out.push([combo, amount, pop]);
    }
    return out;
  };
  let k = 0;
  for (const [key, n, sep] of [['2t', 2, '-'], ['2f', 2, '='], ['3t', 3, '-'], ['3f', 3, '='], ['kaku', 2, '=']]) {
    if (k >= rest.length) break;
    pay[key] = rows(rest[k], n, sep); k++;
  }
  for (const key of ['tan', 'fuku']) {
    if (k >= rest.length) break;
    const out = [];
    for (const f of rest[k]) {
      const nums = f.map(strip).filter(Boolean);
      const i = nums.indexOf('円');
      if (i >= 2 && isDigit(nfkc(nums[0]))) out.push([nfkc(nums[0]), yen(nums[i - 1]), null]);
    }
    pay[key] = out; k++;
  }
  return { status_rs2: status, henkan_flag: head.length > 1 ? head[1] : '', refund: (head[2] || '').match(/[1-6]/g) || [], pay, henkan: [] };
}

// ---------- 1日分を作る(get は 0.7秒あけて取り、403/404・エラーページは null) ----------
const isCancel = c => !!(c && c.includes('中止'));

async function fetchPre(get, data, ymd, jo, ve, races, cancel, now) {
  const pre = (data.pre = data.pre || {})[jo] = (data.pre[jo] || {});
  const today = now.ymd === ymd;
  const dls = ve.deadlines || [];
  let n = 0;
  const left = [];
  for (let r = 1; r <= 12; r++) if (!(races[String(r)] || {}).status && !isCancel(cancel[r - 1])) left.push(r);
  if (today && left.length) {
    const wx = parseSui(await get(`/m_txt/${jo}/bc_sui_${ymd}_${jo}.txt`));
    n++;
    if (wx) ve.wx = wx;
  }
  for (let rno = 1; rno <= 12; rno++) {
    const key = String(rno);
    if (isCancel(cancel[rno - 1]) || preComplete(pre[key])) continue;
    const res = races[key];
    if (res && res.status) {
      if (key in pre || res.status !== '確定') continue;
    } else {
      const dl = dls[rno - 1] || '';
      if (!today || !/^\d\d:\d\d$/.test(dl)) continue;
      const mins = (+dl.slice(0, 2) * 60 + +dl.slice(3)) - now.min;
      if (mins > PRE_BEFORE) continue;
    }
    const p = parseTkz(await get(`/hp_txt/${jo}/bc_j_tkz_${ymd}_${jo}_${String(rno).padStart(2, '0')}.txt`));
    n++;
    pre[key] = p || pre[key] || {};
  }
  if (today && !NO_ORITEN.has(jo)) n += await fetchOri(get, data, ymd, jo, races, cancel);
  return n;
}
async function fetchOri(get, data, ymd, jo, races, cancel) {
  const pre = (data.pre || {})[jo] || {};
  data.ori = data.ori || {};
  const ori = data.ori[jo] = data.ori[jo] || {};
  let n = 0;
  for (let rno = 1; rno <= 12; rno++) {
    const key = String(rno);
    if (isCancel(cancel[rno - 1]) || !(pre[key] || {}).ex) continue;
    const o = ori[key] || {};
    if (Object.keys(o.v || {}).length >= 6) continue;
    const res = races[key];
    if (res && res.status && key in ori) continue;
    const got = parseOriten(await get(`/txt/${jo}/bc_oriten_${ymd}_${jo}_${String(rno).padStart(2, '0')}.txt`));
    n++;
    ori[key] = got || o;
  }
  if (!Object.keys(ori).length) delete data.ori[jo];
  if (!Object.keys(data.ori).length) delete data.ori;
  return n;
}

// 1レースの着順・払戻(build と resultFast で同じものを使う)。どちらも取れなければ null
async function fetchRace(get, ymd, jo, rr) {
  const rs1 = parseRs1(await get(`/txt/${jo}/bc_rs1_${ymd}_${jo}_${rr}.txt`));
  const rs2 = parseRs2(await get(`/m_txt/${jo}/bc_rs2_${ymd}_${jo}_${rr}.txt`));
  if (!rs1 && !rs2) return null;
  const r = {};
  if (rs1) for (const k of ['order', 'st', 'course', 'kimarite', 'weather', 'wind_dir', 'wind', 'wave']) r[k] = rs1[k];
  if (rs2) r.pay = rs2.pay;
  const st2 = rs2 ? rs2.status_rs2 : '';
  if (st2 === '3') r.status = '中止';
  else if (rs2 && !rs2.pay['3t'].length) r.status = '不成立';
  else r.status = '確定';
  r.henkan = (r.order || []).filter(o => ['欠', 'K', 'K0', 'K1'].includes(o[0])).map(o => o[1]);
  r.done = !!(['中止', '不成立'].includes(r.status) || (rs1 && r.order.length && ((r.pay || {})['3t'] || []).length));
  // 着順より先に払戻が出たもの(BOAT ARENA の精算用。2026/12/26 ユーザーの了承)。done・henkan の意味は変えない。
  // refund＝払戻のファイルの1行目に載る返還艇(F・L・欠場。「1<TAB>1<TAB>1456」の3列目)。着順が無くても分かる
  // 返還ありの印(1)なのに艇番が読めないときは、先に載せない
  if (r.status === '確定' && ((r.pay || {})['3t'] || []).length && (rs2.henkan_flag !== '1' || rs2.refund.length)) {
    r.paid = true;
    r.refund = rs2.refund.map(Number);
  }
  return r;
}

// 全体の取得(live_results.py の build)。prev は前の回の results(同じ日なら続きから)
export async function build(get, ymd, prev, now, maxNew = 400) {
  const hold = await get(`/api_txt/getHoldingList2_${ymd}.json`);
  let info = [];
  try { info = hold ? (JSON.parse(hold).return_info || []) : []; } catch (e) { info = []; }
  const data = (prev && prev.date === ymd) ? prev : { date: ymd, venues: {} };
  const venues = data.venues = data.venues || {};
  let nw = 0;
  for (const v of info) {
    const jo = String(v.RaceStudiumNo || '').padStart(2, '0');
    if (!JO_NAME[jo]) continue;
    const ve = venues[jo] = venues[jo] || { name: JO_NAME[jo], races: {} };
    Object.assign(ve, {
      grade: v.RaceGrade || '', title: nfkc(v.HoldingTitle || ''), day: nfkc(v.DailyTitle || ''),
      nighter: (v.NighterFlag || '') === 'Y', deadlines: v.DeadlineTimeAll || [], cancel: v.CancelStatusAll || [],
    });
    const races = ve.races = ve.races || {};
    const rc1 = parseRc1(await get(`/m_txt/${jo}/bc_rc1_${ymd}_${jo}.txt`));
    const cancel = v.CancelStatusAll || [];
    for (let rno = 1; rno <= 12; rno++) {
      const key = String(rno), rr = String(rno).padStart(2, '0');
      if (isCancel(cancel[rno - 1])) { races[key] = { status: '中止', done: true }; continue; }
      if (!rc1[rno]) continue;
      if (['確定', '不成立', '中止'].includes((races[key] || {}).status) && races[key].done) continue;
      if (nw >= maxNew) continue;
      const r = await fetchRace(get, ymd, jo, rr);
      nw++;
      if (r) races[key] = r;
    }
    nw += await fetchPre(get, data, ymd, jo, ve, races, cancel, now);
  }
  data.updated = now.iso;
  return { data, n: nw };
}

// 結果待ちのレースだけ急いで(2026/12/23 ユーザーの了承。全体の取得は3分に1回なので、そのあいだの回に見る)。
// 締切から WAIT_FROM 分たっても結果が無いレースのある場だけ、結果の一覧(rc1)を1場1件見て、出ていたレースの着順・払戻を取る。
// 増えるのは「結果待ちの場の数」件だけ。締切から WAIT_TO 分を過ぎたもの(中断など)は、全体の取得に任せる。変わったら件数を返す
export const WAIT_FROM = 6, WAIT_TO = 40;
export function waiting(ve, now) {
  const races = ve.races || {}, cancel = ve.cancel || [], out = [];
  // 先のレースがもう確定しているのに載らないものは、待っても変わらないことが多いので、全体の取得に任せる(毎分見続けない)
  const last = Math.max(0, ...Object.keys(races).filter(k => races[k].done).map(Number));
  (ve.deadlines || []).forEach((dl, i) => {
    if (i + 1 < last) return;
    const r = races[String(i + 1)] || {};
    if (isCancel(cancel[i]) || (r.status && r.done)) return;
    if (!/^\d\d:\d\d$/.test(dl)) { if (dl === '確定') out.push(i + 1); return; }
    const past = now.min - (+dl.slice(0, 2) * 60 + +dl.slice(3));
    if (past >= WAIT_FROM && past <= WAIT_TO) out.push(i + 1);
  });
  return out;
}
export async function resultFast(get, data, now) {
  let got = 0;
  for (const [jo, ve] of Object.entries(data.venues || {})) {
    const list = waiting(ve, now);
    if (!list.length) continue;
    const rc1 = parseRc1(await get(`/m_txt/${jo}/bc_rc1_${data.date}_${jo}.txt`));
    for (const rno of list) {
      if (!rc1[rno]) continue;
      const r = await fetchRace(get, data.date, jo, String(rno).padStart(2, '0'));
      const had = (ve.races || {})[String(rno)] || {};
      // 着順と払戻がそろったら載せる。払戻だけ先に出たら、1回だけ先に載せて(paid)、着順は次の回からも待つ
      if (!r || !(r.done || (r.paid && !had.paid))) continue;
      (ve.races = ve.races || {})[String(rno)] = r;
      if (r.done && r.status === '確定' && ve.deadlines) ve.deadlines[rno - 1] = '確定';
      got++;
    }
  }
  if (got) data.updated = now.iso;
  return got;
}

// 結果がまだのレースが残っているか(23時台は、残っているときだけ取りに行く)
export const unfinished = data => Object.values((data || {}).venues || {}).some(ve =>
  (ve.deadlines || []).some((dl, i) => !isCancel((ve.cancel || [])[i]) && !isCancel(dl) && !((ve.races || {})[String(i + 1)] || {}).done));

// 直前情報だけ急いで(live_pre_fast.py の run)。data は今日の results。変わったら true
export async function preFast(get, data, now) {
  let got = 0;
  for (const [jo, ve] of Object.entries(data.venues || {})) {
    const races = ve.races || {}, cancel = ve.cancel || [], dls = ve.deadlines || [];
    const pre = (data.pre = data.pre || {})[jo] = (data.pre[jo] || {});
    for (let rno = 1; rno <= 12; rno++) {
      const key = String(rno);
      if (isCancel(cancel[rno - 1]) || preComplete(pre[key])) continue;
      if ((races[key] || {}).status) continue;
      const dl = dls[rno - 1] || '';
      if (!/^\d\d:\d\d$/.test(dl)) continue;
      if (+dl.slice(0, 2) * 60 + +dl.slice(3) - now.min > PRE_BEFORE) continue;
      const p = parseTkz(await get(`/hp_txt/${jo}/bc_j_tkz_${data.date}_${jo}_${String(rno).padStart(2, '0')}.txt`));
      if (p && JSON.stringify(p) !== JSON.stringify(pre[key])) { pre[key] = p; got++; }
    }
  }
  if (got) data.updated = now.iso;
  return got;
}
