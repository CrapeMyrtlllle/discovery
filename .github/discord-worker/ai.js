// AI予想の画像を返す「/ai予想」（2026-12-19）
// 場 → レース をボタンで選ぶと、そのレースの1枚画像が本人にだけ出る。場とレースを打って直接出すこともできる。
// 画像と一覧は PC（自動化スクリプト\ai2\v2_discord_cmd.py）が前もって置いておく（POST /admin/ai-image・/admin/ai-index）。
// 会員限定のレース（一覧の m=1。配当狙い・穴狙い）は、会員ロールの人にだけ画像を渡す。ロールを確かめられないときは渡さない。
import { VENUES } from './motor.js';
import { withRole } from './discord_api.js';

const API = 'https://discord.com/api/v10';
export const AI_CMD = 'ai予想';
export const AI_COMMAND = {
  name: AI_CMD, type: 1, description: 'AI予想の画像を見る（何も入れずに送ると、場とレースをボタンで選べます）',
  options: [
    { type: 3, name: '場', description: '場の名前（打ち始めると候補が出ます）', required: false, autocomplete: true },
    { type: 4, name: 'レース', description: '1〜12', required: false, min_value: 1, max_value: 12 },
  ],
};
export const AI_MSG = {
  notReady: 'ただいま準備中です。しばらくしてからお試しください',
  pick: '場を選んでください',
  pickRace: 'レースを選んでください',
  noVenue: (v) => `${v}は開催がありません。場を選んでください`,
  noRace: (v, r) => `${v}の${r}Rはありません`,
  noShot: (v, r) => `${v}${r}Rの画像はまだ用意できていません。しばらくしてからお試しください`,
  member: (v, r) => `${v}${r}Rは会員限定です。会員認証をすると見られます`,
  fail: '画像を出せませんでした。もう一度お試しください',
};
export const YOMI = { 桐生: 'きりゅう', 戸田: 'とだ', 江戸川: 'えどがわ', 平和島: 'へいわじま', 多摩川: 'たまがわ', 浜名湖: 'はまなこ', 蒲郡: 'がまごおり',
  常滑: 'とこなめ', 津: 'つ', 三国: 'みくに', びわこ: 'びわこ', 住之江: 'すみのえ', 尼崎: 'あまがさき', 鳴門: 'なると', 丸亀: 'まるがめ', 児島: 'こじま',
  宮島: 'みやじま', 徳山: 'とくやま', 下関: 'しものせき', 若松: 'わかまつ', 芦屋: 'あしや', 福岡: 'ふくおか', 唐津: 'からつ', 大村: 'おおむら' };
const MAX_SHOT = 1900000;   // 台帳の1行の上限（2MB）より少し小さく
const NEAR_N = 5;

const btn = (label, custom_id, style = 2, disabled = false) => ({ type: 2, style, label: label.slice(0, 80), custom_id, disabled });
function rows(buttons, per) {
  const out = [];
  for (let i = 0; i < buttons.length; i += per) out.push({ type: 1, components: buttons.slice(i, i + per) });
  return out;
}
// 日本時間の {d: YYYYMMDD, hm: HH:MM}
export function jstNow(ms) {
  const s = new Date(ms + 9 * 3600 * 1000).toISOString();
  return { d: s.slice(0, 10).replace(/-/g, ''), hm: s.slice(11, 16) };
}
// まだ締め切っていないか
const open = (ix, x, now) => { const t = jstNow(now); return ix.date > t.d || (ix.date === t.d && x.dl > t.hm); };
const venuesOf = (ix) => VENUES.filter((v) => ix.races.some((x) => x.v === v));
const tail = (x) => `${x.dl}${x.m ? ' 会員' : ''}`;

async function indexOf(db) {
  try { const ix = JSON.parse((await db.getFlag('ai_index')) || 'null'); return ix && ix.races.length ? ix : null; } catch (e) { return null; }
}

// 1枚目：締切が近いレースと、開催のある場
export function venueView(ix, now, note) {
  const near = ix.races.filter((x) => open(ix, x, now)).sort((a, b) => (a.dl < b.dl ? -1 : a.dl > b.dl ? 1 : 0)).slice(0, NEAR_N);
  const vs = venuesOf(ix);
  const components = rows(near.map((x) => btn(`${x.v}${x.r}R ${tail(x)}`, `ai|r|${x.v}|${x.r}`, 1)), 5);
  if (vs.length > 20) {   // ボタンは全部で5段まで。場が多い日は選択欄にする
    components.push({ type: 1, components: [{ type: 3, custom_id: 'ai|s', placeholder: AI_MSG.pick, options: vs.map((v) => ({ label: v, value: v })) }] });
  } else components.push(...rows(vs.map((v) => btn(v, `ai|v|${v}`)), 5));
  const old = ix.date < jstNow(now).d ? '\n今日の予想はまだ準備中です' : '';
  return { content: `**AI予想　${ix.label}**${old}\n${note || AI_MSG.pick}${near.length ? '（上の段は締切が近いレース）' : ''}`, components, attachments: [] };
}

// 2枚目：その場のレース
export function raceView(ix, v, now, note) {
  const rs = ix.races.filter((x) => x.v === v).sort((a, b) => a.r - b.r);
  if (!rs.length) return venueView(ix, now, AI_MSG.noVenue(v));
  return {
    content: `**${v}　${ix.label}**\n${note || AI_MSG.pickRace}`, attachments: [],
    components: [...rows(rs.map((x) => btn(`${x.r}R ${tail(x)}`, `ai|r|${v}|${x.r}`, open(ix, x, now) ? 1 : 2)), 3),
      { type: 1, components: [btn('場を選び直す', 'ai|top2')] }],
  };
}

function shotNav(ix, x) {
  const has = (r) => ix.races.some((y) => y.v === x.v && y.r === r);
  return [{ type: 1, components: [
    btn('前のレース', `ai|r|${x.v}|${x.r - 1}`, 2, !has(x.r - 1)),
    btn('次のレース', `ai|r|${x.v}|${x.r + 1}`, 2, !has(x.r + 1)),
    btn('場を選び直す', 'ai|top2'),
  ] }];
}

async function isMember(it, env, deps) {
  const mine = (it.member && it.member.roles) || [];
  if (!mine.length) return false;
  const e = await withRole(env, deps);
  return !!(e && e.ROLE_ID && mine.includes(e.ROLE_ID));
}

// 「考え中」の返事を、画像つきに書きかえる
async function sendShot(it, env, db, deps, ix, x) {
  const url = `${API}/webhooks/${it.application_id}/${it.token}/messages/@original`;
  const components = shotNav(ix, x);
  const say = (content) => deps.fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, components, attachments: [] }) });
  try {
    if (x.m && !(await isMember(it, env, deps))) { await say(AI_MSG.member(x.v, x.r)); return; }
    const png = await db.getAiShot(ix.date, x.v, x.r);
    if (!png) { await say(AI_MSG.noShot(x.v, x.r)); return; }
    const name = `ai_${ix.date}_${x.r}R.png`;
    const f = new FormData();
    f.append('payload_json', JSON.stringify({ content: `**${x.v}${x.r}R**　締切 ${x.dl}　${ix.label}`, components, attachments: [{ id: 0, filename: name }] }));
    f.append('files[0]', new Blob([png], { type: 'image/png' }), name);
    const r = await deps.fetch(url, { method: 'PATCH', body: f });
    if (!r.ok) { console.log(`AI予想の画像を出せませんでした（HTTP ${r.status}）`); await say(AI_MSG.fail); }
  } catch (e) {
    console.log('AI予想の画像を出せませんでした（通信エラー）');
    try { await say(AI_MSG.fail); } catch (e2) { /* あきらめる */ }
  }
}

// /ai予想 と、そのボタンの返事（Discord に返す JSON）。関係ないものは null
export async function aiInteraction(it, env, db, deps) {
  const d = it.data || {};
  const now = deps.now();
  const fresh = (data) => ({ type: 4, data: { ...data, flags: 64 } });
  const later = async (type, ix, x) => {
    const p = sendShot(it, env, db, deps, ix, x);
    if (deps.waitUntil) deps.waitUntil(p); else await p;
    return type === 5 ? { type: 5, data: { flags: 64 } } : { type: 6 };
  };
  const find = (ix, v, r) => ix.races.find((x) => x.v === v && x.r === r);
  const opt = (n) => { const o = (d.options || []).find((y) => y.name === n); return o ? o.value : null; };

  if (it.type === 4 && d.name === AI_CMD) {
    const ix = await indexOf(db);
    const q = String(opt('場') || '').trim().replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
    const vs = ix ? venuesOf(ix) : [];
    return { type: 8, data: { choices: vs.filter((v) => !q || v.startsWith(q) || YOMI[v].startsWith(q)).slice(0, 25).map((v) => ({ name: v, value: v })) } };
  }
  if (it.type === 2 && d.name === AI_CMD) {
    const ix = await indexOf(db);
    if (!ix) return fresh({ content: AI_MSG.notReady });
    const v = String(opt('場') || '').trim();
    const r = Number(opt('レース') || 0);
    if (!v) return fresh(venueView(ix, now));
    if (!r || !venuesOf(ix).includes(v)) return fresh(raceView(ix, v, now));
    const x = find(ix, v, r);
    return x ? later(5, ix, x) : fresh(raceView(ix, v, now, AI_MSG.noRace(v, r)));
  }
  const cid = String(d.custom_id || '');
  if (it.type !== 3 || !cid.startsWith('ai|')) return null;
  const [, kind, v, r] = cid.split('|');
  const ix = await indexOf(db);
  if (kind === 'top') return fresh(ix ? venueView(ix, now) : { content: AI_MSG.notReady });   // チャンネルに置いたボタン
  if (!ix) return { type: 7, data: { content: AI_MSG.notReady, components: [], attachments: [] } };
  if (kind === 'top2') return { type: 7, data: venueView(ix, now) };
  if (kind === 'v') return { type: 7, data: raceView(ix, v, now) };
  if (kind === 's') return { type: 7, data: raceView(ix, String((d.values || [])[0] || ''), now) };
  if (kind === 'r') {
    const x = find(ix, v, Number(r));
    return x ? later(6, ix, x) : { type: 7, data: raceView(ix, v, now, AI_MSG.noRace(v, Number(r))) };
  }
  return null;
}

const okDate = (s) => /^\d{8}$/.test(String(s || ''));
// PC からの置き場所。鍵は index.js で確かめてから呼ぶ。返すのは {status, body}
export async function aiAdmin(req, path, env, db, deps) {
  const bad = { status: 400, body: { ok: false } };
  if (path === '/admin/ai-image') {
    const q = new URL(req.url).searchParams;
    const [date, v, r] = [q.get('date'), q.get('v'), Number(q.get('r'))];
    if (!okDate(date) || !VENUES.includes(v) || !(Number.isInteger(r) && r >= 1 && r <= 12)) return bad;
    const b = await req.arrayBuffer();
    const h = new Uint8Array(b.slice(0, 4));
    if (b.byteLength > MAX_SHOT || !(h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47)) return bad;
    await db.putAiShot(date, v, r, b);
    return { status: 200, body: { ok: true } };
  }
  let body;
  try { body = await req.json(); } catch (e) { return bad; }
  if (path === '/admin/ai-index') {
    if (!okDate(body.date) || !Array.isArray(body.races)) return bad;
    const races = body.races.filter((x) => x && VENUES.includes(x.v) && Number.isInteger(x.r) && x.r >= 1 && x.r <= 12 && /^\d\d:\d\d$/.test(x.dl))
      .map((x) => ({ v: x.v, r: x.r, dl: x.dl, m: x.m === 0 ? 0 : 1 }));   // 印が読めないときは会員限定として扱う
    if (!races.length) return bad;
    await db.setFlag('ai_index', JSON.stringify({ date: body.date, label: String(body.label || body.date).slice(0, 40), races }));
    await db.keepAiShots(body.date);
    return { status: 200, body: { ok: true, races: races.length, shots: await db.countAiShots(body.date) } };
  }
  if (path === '/admin/ai-button') {   // チャンネルに「AI予想を見る」を置く（notify: true のときだけ通知あり）
    const id = String(body.channel_id || '');
    if (!/^\d{5,25}$/.test(id)) return bad;
    const r = await deps.fetch(`${API}/channels/${id}/messages`, { method: 'POST',
      headers: { Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: BUTTON_TEXT, flags: body.notify === true ? 0 : 4096, components: [{ type: 1, components: [btn('AI予想を見る', 'ai|top', 1)] }] }) });
    return { status: r.ok ? 200 : 502, body: { ok: r.ok, status: r.status } };
  }
  return { status: 404, body: { ok: false } };
}
export const BUTTON_TEXT = [
  '**AI予想を画像で見る**',
  '下のボタンから場とレースを選ぶと、そのレースのAI予想が画像で出ます。出た画面は押した本人にだけ見えます。',
  '「会員」と付いたレースは、会員認証をした方だけが見られます。',
  '`/ai予想` と打っても同じ画面が出ます。',
].join('\n');
