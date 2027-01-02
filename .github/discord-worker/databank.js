// 「データバンク」チャンネルの照会（2026-12-19）。選手・場・モーターを、ボタンか「/選手」「/場」で引く。だれでも使える・返事は本人にだけ見える。
// カードは PC（自動化スクリプト\discord_databank.py）が毎晩作って置く（POST /admin/databank → /admin/databank-index）。ここでは探して返すだけ。
// 数字は無料のデータバンクと同じもの。機力指数・AP は出さない。
import { VENUES, payloadOf, MOTOR_MSG, jstDate } from './motor.js';
import { YOMI } from './ai.js';

const API = 'https://discord.com/api/v10';
export const DB_COMMANDS = [
  { name: '選手', type: 1, description: '選手の成績と能力ランクを見る',
    options: [{ type: 3, name: '名前', description: '名前（ひらがなでも可）か登録番号。打ち始めると候補が出ます', required: true, autocomplete: true, max_length: 30 }] },
  { name: '場', type: 1, description: '場のコース別1着率・決まり手・出目を見る',
    options: [{ type: 3, name: '場名', description: '場の名前。打ち始めると候補が出ます', required: true, autocomplete: true, max_length: 10 }] },
];
export const DB_MSG = {
  notReady: 'ただいま準備中です。しばらくしてからお試しください',
  none: '選手が見つかりませんでした。名前（ひらがなでも可）か登録番号4けたで、もう一度お試しください',
  many: (n) => `${n}人見つかりました。名前をもう少し長く入れるか、登録番号でお試しください`,
  pickRacer: (n) => `${n}人見つかりました。選手を選んでください`,
  shotFail: '画像を出せませんでした。もう一度お試しください',
  rankNotReady: 'ランキングは準備中です。しばらくしてからお試しください',
  rankOld: '今日のランキングは準備中です。あしたの分は夜に出ます',
  rankNone: '条件に合う選手がいません',
  rankOff: 'ランキングは終了しました',
  pickVenue: '場を選んでください',
  noVenue: '場が見つかりませんでした。候補から選んでください',
};
// 選手の画像（PC の discord_databank_shot.py がデータバンクの画面から作って置く）
export const SHOTS = { a: '能力', c: '成績', l: '負け方・出目', r: '直近の走' };
// ランキング（PC の discord_databank_rank.py が画像と一覧を置く）。今日＝番組表で走る選手・場でしぼる／全選手＝直近2年・枠でしぼる
export const RANK_TODAY = { mk: 'まくり屋', sa: '差し屋' };
export const RANK_ALL = { w: '1着率', t3: '3連対率', st: 'スタート', tn: '単勝回収率', fk: '複勝回収率' };
export const RANKS = { ...RANK_TODAY, ...RANK_ALL };
const WAKU = ['全枠', '1枠', '2枠', '3枠', '4枠', '5枠', '6枠'];
const ALL = '全場';
const MAX_SHOT = 1900000;   // 台帳の1行の上限（2MB）より少し小さく
// 選手の画像とランキングを出すか（wrangler.toml の DATABANK_IMAGES）。2026-12-19 ユーザー指示で没＝"0"。選手は文字のカードだけにする
const imagesOn = (env) => env.DATABANK_IMAGES === '1';
export const DB_GUIDE = [
  '**データバンク**',
  '下のボタンから、選手・場・モーターのデータを調べられます。出た画面は押した本人にだけ見えます。',
  '',
  '**選手**　名前（ひらがなでも可）か登録番号を入れると、能力・成績・負け方と出目・直近の走の画像',
  '**場**　コース別の1着率・決まり手・よく出る出目',
  '**モーター**　場と号機を選ぶと、使った選手と着順',
  '**ランキング**　今日走るまくり屋・差し屋と、全選手の1着率・スタート・回収率など（枠別もあり）',
  '',
  '`/選手`・`/場` と打っても同じ画面が出ます。データは毎晩更新します。',
].join('\n');
export const DB_GUIDE_TEXT = DB_GUIDE.replace('を入れると、能力・成績・負け方と出目・直近の走の画像', 'を入れると、成績と能力ランク').replace(/\*\*ランキング\*\*.*\n/, '');

const btn = (label, custom_id) => ({ type: 2, style: 1, label, custom_id });
const row = (c) => ({ type: 1, components: [c] });
const venueSelect = (cid) => row({ type: 3, custom_id: cid, placeholder: DB_MSG.pickVenue, options: VENUES.map((v) => ({ label: v, value: v })) });
const modal = (custom_id, title, id, label, max_length, placeholder) =>
  ({ type: 9, data: { custom_id, title, components: [row({ type: 4, custom_id: id, label, style: 1, min_length: 1, max_length, placeholder, required: true })] } });
const own = (data) => ({ type: 4, data: { ...data, flags: 64 } });

// 異体字・かな・空白・全角のちがいをそろえる
const VAR = { 髙: '高', 﨑: '崎', 濵: '浜', 濱: '浜', 邉: '辺', 邊: '辺', 齋: '斉', 齊: '斉', 斎: '斉', 澤: '沢', 瀧: '滝', 廣: '広', 眞: '真', 德: '徳', 嶋: '島', 國: '国' };
export const norm = (s) => String(s || '').normalize('NFKC').replace(/\s/g, '')
  .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/./gu, (c) => VAR[c] || c);

async function players(db) {
  try { return JSON.parse((await db.getFlag('db_index')) || 'null'); } catch (e) { return null; }
}
function search(list, text) {
  const q = norm(text);
  if (!q) return [];
  if (/^\d+$/.test(q)) return list.filter((p) => (q.length === 4 ? p[0] === q : p[0].startsWith(q)));
  const keys = list.map((p) => [p, norm(p[1]), norm(p[2])]);
  const exact = keys.filter(([, n, y]) => n === q || y === q);
  if (exact.length) return exact.map((x) => x[0]);
  const head = keys.filter(([, n, y]) => n.startsWith(q) || y.startsWith(q));
  return (head.length ? head : keys.filter(([, n, y]) => n.includes(q) || y.includes(q))).map((x) => x[0]);
}
const label = (p) => `${p[1]}（${p[0]}${p[3] ? '・' + p[3] : ''}）`.slice(0, 100);

async function racerCard(db, reg, now) {
  const p = payloadOf2(await db.getCard('r', reg));
  if (!p) return { content: DB_MSG.none };
  const { rd, rl, ...out } = p;
  // 出走は、番組表の日が今日（日本時間）より前なら出さない
  if (rl && rd >= jstDate(now)) out.embeds[0].fields = [{ name: `出走（${rd.slice(5)}）`, value: rl, inline: false }, ...out.embeds[0].fields];
  return out;
}
function payloadOf2(body) { try { return body ? JSON.parse(body) : null; } catch (e) { return null; } }

// 画像の上の文と、画像を切り替えるボタン
function shotText(card, k, reg) {
  const e = card.embeds[0];
  const run = e.fields.find((f) => f.name.startsWith('出走（'));
  return {
    content: `**${e.title}**${run ? `\n${run.name}　${run.value.replace(/\n/g, '・')}` : ''}`,
    components: [{ type: 1, components: Object.entries(SHOTS).map(([x, l]) => ({ type: 2, style: x === k ? 1 : 2, label: l, custom_id: `db|s|${reg}|${x}`, disabled: x === k })) }, ...(card.components || [])],
  };
}
// 「考え中」の返事を、画像つき（png が無ければ文だけ）に書きかえる。うまくいかなければ失敗の文
async function patchShot(it, deps, t, png, name) {
  const url = `${API}/webhooks/${it.application_id}/${it.token}/messages/@original`;
  const say = (data) => deps.fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...data, attachments: [] }) });
  try {
    if (!png) { await say(t); return; }
    const f = new FormData();
    f.append('payload_json', JSON.stringify({ ...t, attachments: [{ id: 0, filename: name }] }));
    f.append('files[0]', new Blob([png], { type: 'image/png' }), name);
    const r = await deps.fetch(url, { method: 'PATCH', body: f });
    if (!r.ok) { console.log(`画像を出せませんでした（HTTP ${r.status}）`); await say({ ...t, content: `${t.content}\n${DB_MSG.shotFail}` }); }
  } catch (e) {
    console.log('画像を出せませんでした（通信エラー）');
    try { await say({ content: DB_MSG.shotFail }); } catch (e2) { /* あきらめる */ }
  }
}
const later = async (deps, p, type) => {
  if (deps.waitUntil) deps.waitUntil(p); else await p;
  return type === 5 ? { type: 5, data: { flags: 64 } } : { type: 6 };
};

// ランキング。db_rank＝{date: YYYY/MM/DD（番組表の日）, label, lists: {種類: {場か枠: [[登録番号, 表示名]]}}}
async function openRank(it, env, db, deps, kind, key, type) {
  if (!imagesOn(env)) return type === 5 ? own({ content: DB_MSG.rankOff }) : { type: 7, data: { content: DB_MSG.rankOff, components: [], attachments: [] } };
  let ix = null;
  try { ix = JSON.parse((await db.getFlag('db_rank')) || 'null'); } catch (e) { ix = null; }
  if (!ix) return type === 5 ? own({ content: DB_MSG.rankNotReady }) : { type: 7, data: { content: DB_MSG.rankNotReady, components: [], attachments: [] } };
  const today = kind in RANK_TODAY;
  const names = today ? RANK_TODAY : RANK_ALL;
  const old = today && ix.date < jstDate(deps.now());   // 番組表の日が過ぎた
  const keys = today ? [ALL, ...VENUES] : WAKU;
  const lists = ix.lists[kind] || {};
  const v = keys.includes(key) && key in lists ? key : keys[0];
  const list = old ? [] : lists[v] || [];
  const b = (label, cid, on) => ({ type: 2, style: on ? 1 : 2, label, custom_id: cid, disabled: on });
  const components = [
    { type: 1, components: [b('今日のランキング', 'db|k|mk', today), b('全選手のランキング', 'db|k|w', !today)] },
    { type: 1, components: Object.entries(names).map(([x, l]) => b(l, `db|k|${x}|${v}`, x === kind)) },
  ];
  const ks = old ? [] : keys.filter((x) => x === keys[0] || lists[x]);
  if (ks.length > 1) components.push(row({ type: 3, custom_id: `db|kv|${kind}`, placeholder: today ? '場でしぼる' : '枠でしぼる', options: ks.map((x) => ({ label: x, value: x, default: x === v })) }));
  // 同じ選手が2行（ちがう枠）のとき、選択欄の値が重ならないように1つにする
  const seen = new Set();
  const opts = list.filter((x) => !seen.has(x[0]) && seen.add(x[0])).slice(0, 25);
  if (opts.length) components.push(row({ type: 3, custom_id: 'db|rs', placeholder: '選手を選ぶと、能力の画像が出ます', options: opts.map(([reg, l]) => ({ label: String(l).slice(0, 100), value: reg })) }));
  const note = old ? `\n${DB_MSG.rankOld}` : list.length ? '' : `\n${DB_MSG.rankNone}`;
  const content = `**${today ? `今日のランキング　${ix.label}` : '全選手のランキング'}　${names[kind]}　${v}**${note}`;
  const png = list.length ? await db.getShot(`k:${kind}`, `${ix.date.replace(/\//g, '')}|${v}`) : null;
  return later(deps, patchShot(it, deps, { content, components }, png, `rank_${kind}.png`), type);
}

async function sendRacerShot(it, db, deps, reg, k) {
  const card = await racerCard(db, reg, deps.now());
  if (!card.embeds) return patchShot(it, deps, card);
  const t = shotText(card, k, reg);
  const png = await db.getShot(reg, k);
  return patchShot(it, deps, png ? t : { ...t, content: `${t.content}\n${DB_MSG.shotFail}` }, png, `racer_${reg}_${k}.png`);
}
// 選手を開く。画像があれば画像（type 5＝新しい返事・6＝今の画像を差し替え）、まだ無ければ文字のカード
async function openRacer(it, env, db, deps, reg, k = 'a', type = 5) {
  if (!imagesOn(env)) {   // 前に出した画像のボタンを押したとき（type 6）は、画像を外して文字のカードに替える
    const c = await racerCard(db, reg, deps.now());
    return type === 5 ? own(c) : { type: 7, data: { content: '', embeds: [], components: [], ...c, attachments: [] } };
  }
  if (type === 5 && !(await db.hasShot(reg))) return own(await racerCard(db, reg, deps.now()));
  return later(deps, sendRacerShot(it, db, deps, reg, k), type);
}

async function racerReply(it, env, db, deps, text) {
  const list = await players(db);
  if (!list) return own({ content: DB_MSG.notReady });
  const hit = search(list, text);
  if (!hit.length) return own({ content: DB_MSG.none });
  if (hit.length === 1) return openRacer(it, env, db, deps, hit[0][0]);
  if (hit.length > 25) return own({ content: DB_MSG.many(hit.length) });
  return own({ content: DB_MSG.pickRacer(hit.length), components: [row({ type: 3, custom_id: 'db|rs', placeholder: '選手を選ぶ', options: hit.map((p) => ({ label: label(p), value: p[0] })) })] });
}
async function venueReply(db, v) {
  if (!VENUES.includes(v)) return { content: DB_MSG.noVenue };
  return payloadOf2(await db.getCard('v', v)) || { content: DB_MSG.notReady };
}
async function motorReply(db, v, text) {
  if (!VENUES.includes(v)) return { content: DB_MSG.noVenue };
  if (!(await db.getFlag('motors_date'))) return { content: DB_MSG.notReady };
  const m = /^(\d{1,2})(号機)?$/.exec(norm(text));
  return (m && payloadOf(await db.getMotor(v, Number(m[1])))) || { content: MOTOR_MSG.none(v, m ? Number(m[1]) : '入力した') };
}

// 関係のない操作なら null。返すのは Discord への返事まるごと
export async function dbInteraction(it, env, db, deps) {
  const d = it.data || {};
  const opt = (n) => { const o = (d.options || []).find((x) => x.name === n); return o ? String(o.value) : ''; };
  if (d.name === '選手') {
    if (it.type === 4) {
      const list = (await players(db)) || [];
      return { type: 8, data: { choices: search(list, opt('名前')).slice(0, 25).map((p) => ({ name: label(p), value: p[0] })) } };
    }
    if (it.type === 2) return racerReply(it, env, db, deps, opt('名前'));
  }
  if (d.name === '場') {
    if (it.type === 4) {
      const q = norm(opt('場名'));
      return { type: 8, data: { choices: VENUES.filter((v) => !q || v.startsWith(q) || YOMI[v].startsWith(q)).slice(0, 25).map((v) => ({ name: v, value: v })) } };
    }
    if (it.type === 2) return own(await venueReply(db, opt('場名').trim()));
  }
  const cid = String(d.custom_id || '');
  if (!cid.startsWith('db|')) return null;
  const [, kind, arg, arg2] = cid.split('|');
  const val = String((d.values || [])[0] || '');
  if (it.type === 3) {
    if (kind === 'r') return modal('db|rm', '選手を調べる', 'q', '名前か登録番号', 30, '例：みね、峰竜太、4320');
    if (kind === 'v') return own({ content: DB_MSG.pickVenue, components: [venueSelect('db|vs')] });
    if (kind === 'm') return own({ content: DB_MSG.pickVenue, components: [venueSelect('db|ms')] });
    if (kind === 'rs') return openRacer(it, env, db, deps, val);
    if (kind === 'k') return openRank(it, env, db, deps, RANKS[arg] ? arg : 'mk', arg2 || '', arg ? 6 : 5);
    if (kind === 'kv' && RANKS[arg]) return openRank(it, env, db, deps, arg, val, 6);
    if (kind === 's' && /^\d{4}$/.test(arg) && SHOTS[arg2]) return openRacer(it, env, db, deps, arg, arg2, 6);
    if (kind === 'vs') {
      const p = await venueReply(db, val);
      return { type: 7, data: { content: '', embeds: [], ...p, components: [...(p.components || []), venueSelect('db|vs')].slice(0, 5) } };
    }
    if (kind === 'ms' && VENUES.includes(val)) return modal(`db|mm|${val}`, `${val}のモーター`, 'no', '号機', 5, '例：12');
  }
  if (it.type === 5) {
    const v = (d.components || []).flatMap((r) => r.components || []).map((c) => c.value || '')[0] || '';
    if (kind === 'rm') return racerReply(it, env, db, deps, v);
    if (kind === 'mm') return own(await motorReply(db, arg, v));
  }
  return null;
}

// PC からの置き場所。鍵は index.js で確かめてから呼ぶ。返すのは {status, body}
export async function dbAdmin(req, path, env, db, deps) {
  const bad = { status: 400, body: { ok: false } };
  let b;
  try { b = await req.json(); } catch (e) { return bad; }
  if (path === '/admin/databank') {   // カードを置く（何回かに分けて送られる）
    const cs = (Array.isArray(b.cards) ? b.cards : []).filter((c) => Array.isArray(c) && typeof c[2] === 'string' && c[2].length <= 8000
      && ((c[0] === 'r' && /^\d{4}$/.test(c[1])) || (c[0] === 'v' && VENUES.includes(c[1]))));
    if (!cs.length) return bad;
    await db.putCards(cs);
    return { status: 200, body: { ok: true, cards: cs.length } };
  }
  if (path === '/admin/databank-shots') {   // 選手の画像 {shots: [[登録番号, 種類, base64のPNG]]}
    const ss = [];
    for (const x of Array.isArray(b.shots) ? b.shots : []) {
      const rk = Array.isArray(x) && /^k:/.test(x[0]) && RANKS[x[0].slice(2)] && /^\d{8}\|/.test(x[1]) && [ALL, ...VENUES, ...WAKU].includes(x[1].slice(9));
      if (!Array.isArray(x) || !(rk || (/^\d{4}$/.test(x[0]) && SHOTS[x[1]])) || typeof x[2] !== 'string') return bad;
      let u;
      try { u = Uint8Array.from(atob(x[2]), (c) => c.charCodeAt(0)); } catch (e) { return bad; }
      if (u.length > MAX_SHOT || !(u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47)) return bad;
      ss.push([x[0], x[1], u.buffer]);
    }
    if (!ss.length) return bad;
    await db.putShots(ss);
    return { status: 200, body: { ok: true, shots: ss.length } };
  }
  if (path === '/admin/databank-rank') {   // 画像を全部置いてから一覧を替え、前の日の画像を消す
    if (!/^\d{4}\/\d\d\/\d\d$/.test(b.date || '') || !b.lists || typeof b.lists !== 'object') return bad;
    const lists = {};
    for (const [k, vs] of Object.entries(b.lists)) {
      if (!RANKS[k]) continue;
      lists[k] = {};
      for (const [v, l] of Object.entries(vs || {})) if ([ALL, ...VENUES, ...WAKU].includes(v) && Array.isArray(l)) lists[k][v] = l.filter((x) => Array.isArray(x) && /^\d{4}$/.test(x[0]) && x[1]).slice(0, 25);
    }
    await db.setFlag('db_rank', JSON.stringify({ date: b.date, label: String(b.label || b.date).slice(0, 40), lists }));
    await db.keepRankShots(b.date.replace(/\//g, ''));
    return { status: 200, body: { ok: true, lists: Object.values(lists).reduce((a, x) => a + Object.keys(x).length, 0) } };
  }
  if (path === '/admin/databank-images-clear') {   // 置いた画像（選手・ランキング）を全部消す。{really: true} のときだけ消し、ほかは枚数を返すだけ
    const before = await db.countShots();
    if (b.really === true) { await db.clearShots(); await db.delFlag('db_rank'); }
    return { status: 200, body: { ok: true, before, after: await db.countShots() } };
  }
  if (path === '/admin/databank-index') {   // 全部置いてから一覧を替え、一覧に無い選手のカードを消す
    const ps = (Array.isArray(b.players) ? b.players : []).filter((p) => Array.isArray(p) && /^\d{4}$/.test(p[0]) && p[1]).map((p) => p.slice(0, 4).map(String));
    if (!ps.length) return bad;
    await db.setFlag('db_index', JSON.stringify(ps));
    await db.setFlag('db_date', String(b.date || ''));
    await db.keepCards('r', ps.map((p) => p[0]));
    await db.keepShots(ps.map((p) => p[0]));
    return { status: 200, body: { ok: true, players: ps.length } };
  }
  if (path === '/admin/databank-button') {   // チャンネルに案内とボタンを置く（通知なし）
    const id = String(b.channel_id || '');
    if (!/^\d{5,25}$/.test(id)) return bad;
    const r = await deps.fetch(`${API}/channels/${id}/messages`, { method: 'POST',
      headers: { Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: imagesOn(env) ? DB_GUIDE : DB_GUIDE_TEXT, flags: 4096, components: [{ type: 1, components: [btn('選手を調べる', 'db|r'), btn('場を調べる', 'db|v'), btn('モーターを調べる', 'db|m'), ...(imagesOn(env) ? [btn('ランキング', 'db|k')] : [])] }] }) });
    return { status: r.ok ? 200 : 502, body: { ok: r.ok, status: r.status } };
  }
  return { status: 404, body: { ok: false } };
}
