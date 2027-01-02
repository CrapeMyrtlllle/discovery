// メダルゲームの計算（精算・締切・買い目・オッズ・保存・収支・演出）。画面は index.html。
// 設計: docs/superpowers/specs/2026-12-20-medal-game-design.md
export const START = 1000;   // 最初のメダル
export const UNIT = 10;      // 1点のメダル（100円の舟券1枚）
export const REFILL = 100;   // 0になった翌日の補充

// 3連単120通り（1-2-3 … 6-5-4）。オッズ配列の並びと同じ
export const ORDER3 = [];
for (let i = 1; i <= 6; i++) for (let j = 1; j <= 6; j++) for (let k = 1; k <= 6; k++)
  if (i !== j && j !== k && i !== k) ORDER3.push(`${i}-${j}-${k}`);
const POS3 = Object.fromEntries(ORDER3.map((c, i) => [c, i]));

const LEN = { tan: 1, '2t': 2, '3t': 3 };

// picks: 着ごとの艇の集合 → 組番の一覧（同じ艇の重複なし・昇順）
export function expand(type, picks) {
  const n = LEN[type];
  const sets = (picks || []).slice(0, n).map(p => [...new Set(p || [])].sort((a, b) => a - b));
  if (sets.length < n || sets.some(s => !s.length)) return [];
  let out = [[]];
  for (const s of sets) out = out.flatMap(c => s.filter(b => !c.includes(b)).map(b => [...c, b]));
  return out.map(c => c.join('-'));
}

// 締切が HH:MM で、今（日本時間 HH:MM）より後なら買える
export function canBuy(deadline, nowHM) {
  if (!/^\d{1,2}:\d{2}$/.test(deadline || '')) return false;
  const m = s => { const [h, mi] = s.split(':').map(Number); return h * 60 + mi; };
  return m(nowHM) < m(deadline);
}

// 舟券1枚の精算。払戻は確定払戻金(円)÷100×メダル
export function settle(ticket, race) {
  const medals = ticket.medals;
  if (!race) return { state: 'pending', back: 0 };
  if (race.status === '中止' || race.status === '不成立') return { state: 'refund', back: medals };
  if (!race.done) return { state: 'pending', back: 0 };
  const boats = String(ticket.combo).split('-').map(Number);
  if ((race.henkan || []).some(b => boats.includes(Number(b)))) return { state: 'refund', back: medals };
  const row = ((race.pay || {})[ticket.type] || []).find(r => r[0] === ticket.combo);
  if (!row) return { state: 'lost', back: 0 };
  return { state: 'won', back: Math.floor(row[1] / 100 * medals) };
}

export function odds3(oddsRace, combo) {
  const v = oddsRace && oddsRace.o ? oddsRace.o[POS3[combo]] : undefined;
  return typeof v === 'number' && v > 0 ? v : null;
}

export function ranking3(oddsRace) {
  if (!oddsRace || !oddsRace.o) return [];
  return ORDER3.map(combo => ({ combo, odds: odds3(oddsRace, combo) }))
    .filter(x => x.odds !== null).sort((a, b) => a.odds - b.odds);
}

export function newState() { return { medals: START, tickets: [], zeroYmd: null, refillYmd: null }; }

export function loadState(raw) {
  try {
    const s = JSON.parse(raw);
    if (s && typeof s === 'object' && typeof s.medals === 'number' && Array.isArray(s.tickets)) return { ...newState(), ...s };
  } catch (e) { /* 壊れていたら最初から */ }
  return newState();
}

// メダル0になった日の翌日以降に1回だけ補充
export function refill(state, todayYmd) {
  if (state.medals > 0 || !state.zeroYmd || state.zeroYmd >= todayYmd || state.refillYmd === todayYmd) return state;
  return { ...state, medals: state.medals + REFILL, refillYmd: todayYmd, zeroYmd: null };
}

export function stats(tickets) {
  let bet = 0, back = 0;
  for (const t of tickets) if (t.state === 'won' || t.state === 'lost') { bet += t.medals; back += t.back || 0; }
  return { bet, back, rate: bet ? Math.round(back / bet * 1000) / 1000 : null };
}

export function pendingDays(tickets) {
  return [...new Set(tickets.filter(t => !t.state || t.state === 'pending').map(t => t.ymd))].sort();
}

const TITLES = [[30000, 'SGレーサー'], [10000, 'G1レーサー'], [5000, 'A1級'], [2000, 'A2級'], [1000, 'B1級'], [500, 'B2級'], [0, '見習い']];
export function titleFor(medals) { return TITLES.find(([n]) => medals >= n)[1]; }

// 演出の大きさ 0:なし 1:10倍未満 2:100倍未満 3:100倍以上
export function fanfare(back, medals) {
  if (!back) return 0;
  const x = back / medals;
  return x < 10 ? 1 : x < 100 ? 2 : 3;
}

// レース再現の材料: 進入（1コースから順の艇）・ST・着順（完走した艇）・決まり手
export function replay(race) {
  if (!race || !race.done || !race.order || !race.order.length) return null;
  const st = {}, flying = [];
  for (const [b, v] of Object.entries(race.st || {})) {
    const m = String(v).match(/^([FL]?)(\d*\.\d+)$/);
    if (!m) continue;
    st[b] = Number(m[2]);
    if (m[1]) flying.push(Number(b));
  }
  const order = race.order.filter(o => /^\d+$/.test(String(o[0]))).map(o => Number(o[1]));
  return { lanes: (race.course || []).map(Number), st, order, kimarite: race.kimarite || '', flying };
}
