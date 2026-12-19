// モーター照会（Discoveryモーターフォーラム・2026-12-14）
// フォーラムの場ごとの投稿（投稿の名前に場名）の中で「/モーター 号機:12」と打つと、その場のそのモーターの過去データを本人にだけ返す。
// 返事の文は PC（自動化スクリプト\discord_motor.py）がモーター整備カルテのデータから作って POST /admin/motors で置いておく。
// ここでは文を探して返すだけ（3秒以内に返すため、外へは通信しない）。
const API = 'https://discord.com/api/v10';
const headers = (env) => ({ Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' });

export const VENUES = ['桐生', '戸田', '江戸川', '平和島', '多摩川', '浜名湖', '蒲郡', '常滑', '津', '三国', 'びわこ', '住之江',
  '尼崎', '鳴門', '丸亀', '児島', '宮島', '徳山', '下関', '若松', '芦屋', '福岡', '唐津', '大村'];

export const COMMAND = {
  name: 'モーター', type: 1, description: 'この場のモーターの過去データ（過去3節の使用者・前走者の最終コメントなど）',
  options: [{ type: 4, name: '号機', description: 'モーターの番号（打ち始めると今日乗る選手つきの候補が出ます）', required: true, min_value: 1, max_value: 99, autocomplete: true }],
};

// 「/ランキング」（2026-12-14 追加）。項目は3つ・上位10機。文は PC が作って置く
export const RANK_KINDS = { m2: '2連対率（番組表）', ex: '展示タイムの順位平均', t2: '過去3節の2連対' };
export const RANK_COMMAND = {
  name: 'ランキング', type: 1, description: 'この場のモーターの上位10機',
  options: [{ type: 3, name: '項目', description: '並べる項目', required: true,
    choices: Object.entries(RANK_KINDS).map(([value, name]) => ({ name, value })) }],
};

// 「/レース」（2026-12-14 追加）。そのレースの6艇のモーターを1枚に
export const RACE_COMMAND = {
  name: 'レース', type: 1, description: 'この場のレースの6艇のモーターを並べて見る（いちばん新しい番組表）',
  options: [{ type: 4, name: 'レース番号', description: '1〜12', required: true, min_value: 1, max_value: 12 }],
};

export const MOTOR_MSG = {
  where: 'Discoveryモーターフォーラムの、場ごとの投稿の中で打ってください',
  none: (v, n) => `${v}の${n}号機のデータはありません（今のモーターになってから走っていないか、番号がちがいます）`,
  notReady: 'ただいま準備中です。しばらくしてからお試しください',
  noRank: (v, k) => `${v}の「${RANK_KINDS[k] || k}」のランキングは、今は出せません（10走以上の機がまだ無いときなど）`,
  noRace: (v, r, d) => `${v}の${r}Rは、いちばん新しい番組表（${d || '—'}）にありません（開催の無い日です）`,
};

// 投稿の名前から場を決める（いちばん長く合う場名。「津」が別の場名の一部に当たらないように）
export function venueOf(name) {
  const s = String(name || '');
  let hit = '';
  for (const v of VENUES) if (s.includes(v) && v.length > hit.length) hit = v;
  return hit;
}

function optionValue(it, name) {
  for (const o of (it.data && it.data.options) || []) if (o.name === name) return o.value;
  return null;
}

// 打った場所の場（フォーラムの外・場名の無い投稿は ''）
async function placeOf(it, db) {
  const ch = it.channel || {};
  const forum = await db.getFlag('motor_forum');
  if (forum && ch.parent_id !== forum) return '';
  return venueOf(ch.name);
}

// 置いてある中身 → 返事の中身。"{" で始まれば JSON（{embeds, components} か、埋め込み1枚）、ほかは文
export function payloadOf(body) {
  if (!body) return null;
  if (!body.startsWith('{')) return { content: body };
  try {
    const o = JSON.parse(body);
    return o.embeds ? { embeds: o.embeds, components: o.components || [] } : { embeds: [o] };
  } catch (e) {
    return null;
  }
}

export async function rankReply(it, db) {
  const venue = await placeOf(it, db);
  if (!venue) return { content: MOTOR_MSG.where };
  const kind = String(optionValue(it, '項目') || '');
  if (!(await db.getFlag('motors_date'))) return { content: MOTOR_MSG.notReady };
  return (RANK_KINDS[kind] && payloadOf(await db.getRank(venue, kind))) || { content: MOTOR_MSG.noRank(venue, kind) };
}

async function motorOf(db, venue, no) {
  return payloadOf(await db.getMotor(venue, no)) || { content: MOTOR_MSG.none(venue, no) };
}

async function raceOf(db, venue, r) {
  return payloadOf(await db.getVdata(venue, `r${r}`)) || { content: MOTOR_MSG.noRace(venue, r, await db.getFlag('race_date')) };
}

// it＝Discord の APPLICATION_COMMAND。返すのは返事の中身 {content} か {embeds, components}
export async function motorReply(it, db) {
  const venue = await placeOf(it, db);
  if (!venue) return { content: MOTOR_MSG.where };
  const no = Number(optionValue(it, '号機'));
  if (!Number.isInteger(no) || no < 1 || no > 99) return { content: MOTOR_MSG.none(venue, optionValue(it, '号機')) };
  if (!(await db.getFlag('motors_date'))) return { content: MOTOR_MSG.notReady };
  return motorOf(db, venue, no);
}

export async function raceReply(it, db) {
  const venue = await placeOf(it, db);
  if (!venue) return { content: MOTOR_MSG.where };
  const r = Number(optionValue(it, 'レース番号'));
  if (!(await db.getFlag('motors_date'))) return { content: MOTOR_MSG.notReady };
  return raceOf(db, venue, r);
}

// 「/モーター」の号機の欄の候補（APPLICATION_COMMAND_AUTOCOMPLETE）。今日乗る機（「5R」などつき）を先に、最大25
export async function motorChoices(it, db) {
  const venue = await placeOf(it, db);
  if (!venue) return [];
  let list = [];
  try { list = JSON.parse((await db.getVdata(venue, 'ac')) || '[]'); } catch (e) { list = []; }
  const focused = ((it.data && it.data.options) || []).find((o) => o.focused);
  const typed = String((focused && focused.value) || '').replace(/[^0-9]/g, '');
  const hit = list.filter(([no]) => !typed || String(no).startsWith(typed));
  const today = (x) => (/\dR/.test(x[1]) ? 0 : 1);
  return hit.sort((a, b) => today(a) - today(b) || a[0] - b[0]).slice(0, 25).map(([no, name]) => ({ name: String(name).slice(0, 100), value: no }));
}

// ボタン・選択欄（MESSAGE_COMPONENT）。返すのは {type, data}（4＝新しい返事、7＝今のカードを差し替え）か null
export async function componentReply(it, db) {
  const cid = String((it.data && it.data.custom_id) || '');
  const [kind, venue, arg] = cid.split('|');
  if (!VENUES.includes(venue)) return null;
  if (kind === 'mo' || kind === 'mu') {
    const no = Number(arg);
    if (!Number.isInteger(no)) return null;
    return { type: kind === 'mu' ? 7 : 4, data: await motorOf(db, venue, no) };
  }
  if (kind === 'ro') return { type: 4, data: await raceOf(db, venue, Number(arg)) };
  if (kind === 'ms') {
    const no = Number(((it.data && it.data.values) || [])[0]);
    if (!Number.isInteger(no)) return null;
    return { type: 4, data: await motorOf(db, venue, no) };
  }
  return null;
}

// PC から送られた返事の文を置く。{date, items: {場: {号機: 文}}}。送られた場は丸ごと入れ替える
export function cleanMotors(body) {
  const out = {};
  const items = (body && body.items) || {};
  for (const [v, ms] of Object.entries(items)) {
    if (!VENUES.includes(v) || !ms || typeof ms !== 'object') continue;
    out[v] = {};
    for (const [k, t] of Object.entries(ms)) {
      const n = Number(k);
      if (!(Number.isInteger(n) && n >= 1 && n <= 99 && typeof t === 'string' && t)) continue;
      if (t.startsWith('{')) { if (t.length <= 8000) out[v][n] = t; } else out[v][n] = t.slice(0, 2000);
    }
  }
  return out;
}

// ランキング {場: {m2|ex|t2: 文か JSON}}
export function cleanRanks(body) {
  const out = {};
  for (const [v, ks] of Object.entries((body && body.ranks) || {})) {
    if (!VENUES.includes(v) || !ks || typeof ks !== 'object') continue;
    out[v] = {};
    for (const [k, t] of Object.entries(ks)) if (RANK_KINDS[k] && typeof t === 'string' && t && t.length <= 8000) out[v][k] = t;
  }
  return out;
}

// 場ごとのそのほか {場: {r1〜r12（レースのカード）・ac（号機の候補）・top（毎朝の毎朝のランキング）: JSON}}
export function cleanVdata(body) {
  const out = {};
  for (const [v, ks] of Object.entries((body && body.vdata) || {})) {
    if (!VENUES.includes(v) || !ks || typeof ks !== 'object') continue;
    out[v] = {};
    for (const [k, t] of Object.entries(ks)) {
      if (/^(r([1-9]|1[0-2])|ac|top)$/.test(k) && typeof t === 'string' && t && t.length <= 8000) out[v][k] = t;
    }
  }
  return out;
}

// コマンドをこのサーバーに登録する（同じ名前なら上書き。ほかのコマンドは消さない）
export async function registerCommand(env, deps, more = []) {
  try {
    const a = await deps.fetch(`${API}/oauth2/applications/@me`, { method: 'GET', headers: headers(env) });
    if (!a.ok) { console.log(`アプリの情報を取れませんでした（HTTP ${a.status}）`); return false; }
    const appId = (await a.json()).id;
    for (const c of [COMMAND, RANK_COMMAND, RACE_COMMAND, ...more]) {
      const r = await deps.fetch(`${API}/applications/${appId}/guilds/${env.GUILD_ID}/commands`,
        { method: 'POST', headers: headers(env), body: JSON.stringify(c) });
      if (!r.ok) { console.log(`コマンド ${c.name} を登録できませんでした（HTTP ${r.status}）`); return false; }
    }
    return true;
  } catch (e) {
    console.log('コマンドを登録できませんでした（通信エラー）');
    return false;
  }
}

// 日本時間の YYYY/MM/DD
export function jstDate(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

// メッセージを1件消す。'ok'＝消した・もう無い、'fail'＝失敗。回数制限（429）は少し待ってやり直す
async function deleteMessage(env, channelId, id, deps) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await deps.fetch(`${API}/channels/${channelId}/messages/${id}`, { method: 'DELETE', headers: headers(env) });
      if (r.ok || r.status === 404) return 'ok';
      if (r.status !== 429) { console.log(`投稿を消せませんでした（HTTP ${r.status}）`); return 'fail'; }
      let wait = 2;
      try { wait = Number((await r.json()).retry_after) || 2; } catch (e) { /* 本文なし */ }
      await sleep(Math.min(wait, 15) * 1000 + 300);
    } catch (e) {
      return 'fail';
    }
  }
  return 'fail';
}

// 前の日までに置いた毎朝のランキングを消す（2026-12-17 ユーザーの指示）。置いたときに覚えた番号（morning_msgs＝[[日, スレッド, 番号]]）だけを消す。
// 消せなかったものは残して次の朝にもう一度。外への通信は1件1回（Workers の1回の上限50に収めるため一覧は読まない）
async function deleteOldMorning(env, db, deps, today) {
  let list = [];
  try { list = JSON.parse((await db.getFlag('morning_msgs')) || '[]'); } catch (e) { list = []; }
  const rest = [];
  let n = 0;
  for (const m of list) {
    if (m[0] < today && n < 24 && (await deleteMessage(env, m[1], m[2], deps)) === 'ok') n += 1;
    else rest.push(m);
  }
  if (list.length) await db.setFlag('morning_msgs', JSON.stringify(rest));
  return n;
}

// 毎朝7時（日本時間）：前の日までの分を消してから、開催のある場の投稿に「毎朝のランキング」を通知なしで置く（2026-12-14）。
// 番組表の日（race_date）が今日のときだけ・1日1回（force で何度でも）。投稿の場所はフォーラムの投稿の名前から探す
export async function morningPost(env, db, deps, force = false) {
  const today = jstDate(deps.now());
  const res = { posted: [], failed: [], skipped: '', deleted: 0 };
  res.deleted = await deleteOldMorning(env, db, deps, today);
  const rdate = await db.getFlag('race_date');
  if (!force && rdate !== today) { res.skipped = `番組表の日が今日ではありません（${rdate || '—'}）`; return res; }
  if (!force && (await db.getFlag('morning_done')) === today) { res.skipped = '今日はもう置きました'; return res; }
  const forum = await db.getFlag('motor_forum');
  if (!forum) { res.skipped = 'フォーラムがまだありません'; return res; }
  let threads;
  try {
    threads = await findThreads(env, forum, deps);
  } catch (e) {
    res.skipped = '投稿の一覧を取れませんでした（通信エラー）';
    return res;
  }
  let msgs = [];
  try { msgs = JSON.parse((await db.getFlag('morning_msgs')) || '[]'); } catch (e) { msgs = []; }
  for (const v of VENUES) {
    const p = payloadOf(await db.getVdata(v, 'top'));
    if (!p || !threads[v]) continue;
    try {
      const r = await deps.fetch(`${API}/channels/${threads[v]}/messages`,
        { method: 'POST', headers: headers(env), body: JSON.stringify({ ...p, flags: 4096 }) });
      (r.ok ? res.posted : res.failed).push(v);
      if (!r.ok) console.log(`${v}の毎朝のランキングを置けませんでした（HTTP ${r.status}）`);
      else {   // 次の朝に消すため、番号を覚える
        try { msgs.push([today, threads[v], (await r.json()).id]); await db.setFlag('morning_msgs', JSON.stringify(msgs)); } catch (e) { /* 本文なし */ }
      }
    } catch (e) {
      res.failed.push(v);
    }
  }
  await db.setFlag('morning_done', today);
  return res;
}

// 選手コメント（公式サイト）の無い場（記者の文は使わない＝2026-12-14 ユーザーの指示）。説明文から「前走者の最終コメント」を外す
export const NO_COMMENT = ['桐生', '戸田', '江戸川', '平和島', '多摩川', 'びわこ', '住之江', '丸亀'];

// 場ごとの投稿の最初の文（使い方。2026-12-14 にいまある機能すべての説明へ）
export const POST_TEXT = (v) => [
  `**${v}のモーター照会**`,
  `この投稿の中で下のコマンドを打つと、${v}のデータが出ます。返事は打った本人にだけ見えます。`,
  '',
  '**/モーター**　号機を入れると、そのモーターのカード',
  NO_COMMENT.includes(v)
    ? '・2連対率、今節と過去3節の使用者・着順・2連対、展示などの順位平均、部品交換'
    : '・2連対率、前走者の最終コメント、今節と過去3節の使用者・着順・2連対、展示などの順位平均、部品交換',
  '・号機の欄は、打ち始めると今日乗る選手つきの候補が出ます',
  '・カードの下のボタンで、前後の号機・そのレースの6艇・整備カルテへ',
  '',
  '**/レース**　レース番号を入れると、そのレースの6艇のモーターを1枚で',
  '・2連対率、過去3節の2連対、展示の順位平均、今節（前節）の着順',
  '・各艇のボタンで、その機のカードへ',
  '',
  '**/ランキング**　項目を選ぶと、上位10機',
  '・2連対率（番組表）、展示タイムの順位平均、過去3節の2連対',
  '・下の欄で号機を選ぶと、その機のカードへ',
  '',
  '開催のある日は、毎朝7時に「2連対率ランキング」「展示タイムランキング」をここに置きます。データは毎晩更新します。',
].join('\n');

// フォーラムに場ごとの投稿を立てる（桐生が上に来るよう、大村から順に立てる）。only＝立てる場（省けば24場）。
// 投稿は通知を出さない（flags 4096＝@silent。2026-12-14 ユーザーの指示）。回数制限（429）に当たったら retry_after だけ待ってやり直す（1回15秒まで）。立てた場の名前を返す
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function createForumPosts(env, forumId, deps, only = null) {
  const made = [];
  for (const v of [...VENUES].reverse()) {
    if (only && !only.includes(v)) continue;
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) {
      try {
        const r = await deps.fetch(`${API}/channels/${forumId}/threads`, {
          method: 'POST', headers: headers(env),
          body: JSON.stringify({ name: v, message: { content: POST_TEXT(v), flags: 4096 } }),
        });
        if (r.ok) { ok = true; break; }
        if (r.status !== 429) { console.log(`${v}の投稿を立てられませんでした（HTTP ${r.status}）`); return made; }
        let wait = 5;
        try { wait = Number((await r.json()).retry_after) || 5; } catch (e) { /* 本文なし */ }
        if (wait > 15) { console.log(`${v}: 回数制限で${wait}秒待ちのためやめます`); return made; }
        await sleep(wait * 1000 + 300);
      } catch (e) {
        console.log(`${v}の投稿を立てられませんでした（通信エラー）`);
        return made;
      }
    }
    if (!ok) return made;
    made.push(v);
  }
  return made;
}

// フォーラムの場ごとの投稿（ID）を探す。{場: スレッドID}
export async function findThreads(env, forum, deps) {
  const threads = {};
  for (const url of [`${API}/guilds/${env.GUILD_ID}/threads/active`, `${API}/channels/${forum}/threads/archived/public?limit=100`]) {
    const r = await deps.fetch(url, { method: 'GET', headers: headers(env) });
    if (!r.ok) { console.log(`投稿の一覧を取れませんでした（HTTP ${r.status}）`); continue; }
    for (const th of (await r.json()).threads || []) {
      const v = venueOf(th.name);
      if (th.parent_id === forum && v && !threads[v]) threads[v] = th.id;
    }
  }
  return threads;
}

// 立ててある投稿の最初の文（スレッドIDと同じIDのメッセージ）を POST_TEXT に書き換える（書き換えは通知が出ない）。
// しまわれた投稿（archived）は開いてから書き換える。回数制限（429）は少し待ってやり直す
export async function updateForumPosts(env, forum, deps) {
  const res = { updated: [], failed: [] };
  const threads = await findThreads(env, forum, deps);
  for (const v of VENUES) {
    const id = threads[v];
    if (!id) continue;
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) {
      const r = await deps.fetch(`${API}/channels/${id}/messages/${id}`,
        { method: 'PATCH', headers: headers(env), body: JSON.stringify({ content: POST_TEXT(v) }) });
      if (r.ok) { ok = true; break; }
      let j = {};
      try { j = await r.json(); } catch (e) { /* 本文なし */ }
      if (r.status === 429) { await sleep(Math.min(Number(j.retry_after) || 2, 15) * 1000 + 300); continue; }
      if (j.code === 50083 && i === 0) {   // しまわれた投稿
        await deps.fetch(`${API}/channels/${id}`, { method: 'PATCH', headers: headers(env), body: JSON.stringify({ archived: false }) });
        continue;
      }
      console.log(`${v}の説明を書き換えられませんでした（HTTP ${r.status}）`);
      break;
    }
    (ok ? res.updated : res.failed).push(v);
  }
  return res;
}

// もう置いた毎朝の投稿の言葉を替える（pairs＝[[前, 後]]。見出し・項目名・下の注。書き換えは通知が出ない）。ボットが置いたものだけ・新しい50件まで
export async function retitlePosts(env, forum, deps, pairs) {
  const sub = (s) => pairs.reduce((x, [a, b]) => x.split(a).join(b), String(s || ''));
  const res = { updated: [], failed: [] };
  const threads = await findThreads(env, forum, deps);
  for (const v of VENUES) {
    const id = threads[v];
    if (!id) continue;
    const r = await deps.fetch(`${API}/channels/${id}/messages?limit=50`, { method: 'GET', headers: headers(env) });
    if (!r.ok) { console.log(`${v}の投稿を読めませんでした（HTTP ${r.status}）`); res.failed.push(v); continue; }
    for (const m of await r.json()) {
      const e = (m.embeds || [])[0];
      if (!(m.author && m.author.bot) || !e) continue;
      const fields = (e.fields || []).map((x) => ({ name: sub(x.name), value: x.value, inline: !!x.inline }));
      const embed = { title: sub(e.title).trim(), color: e.color, fields, footer: e.footer && { text: sub(e.footer.text) } };
      if (embed.title === e.title && fields.every((x, i) => x.name === e.fields[i].name)) continue;
      const w = await deps.fetch(`${API}/channels/${id}/messages/${m.id}`,
        { method: 'PATCH', headers: headers(env), body: JSON.stringify({ embeds: [embed] }) });
      (w.ok ? res.updated : res.failed).push(v);
    }
  }
  return res;
}

// 番号を覚える前（2026-12-17 まで）に置いた毎朝のランキングの後片付け。このボットが置いたカードのうち、今日より前の日のものだけ。
// 場ごとの投稿の最初の文（使い方。スレッドと同じ番号）は残す。only＝場（1回の通信の上限があるので4場くらいずつ）・dry なら数えるだけ。
// 今日の分は消さず、番号を morning_msgs に覚えて次の朝に消えるようにする（dry のときも）
export async function cleanMorning(env, db, forum, deps, only, dry = true) {
  const res = { found: {}, deleted: 0, failed: 0, kept: 0 };
  const today = jstDate(deps.now());
  const me = await deps.fetch(`${API}/users/@me`, { method: 'GET', headers: headers(env) });
  if (!me.ok) return { ...res, error: `HTTP ${me.status}` };
  const myId = (await me.json()).id;
  const threads = await findThreads(env, forum, deps);
  for (const v of only) {
    const id = threads[v];
    if (!id) continue;
    const r = await deps.fetch(`${API}/channels/${id}/messages?limit=100`, { method: 'GET', headers: headers(env) });
    if (!r.ok) { res.found[v] = `HTTP ${r.status}`; continue; }
    const own = (await r.json()).filter((m) => m.id !== id && m.author && m.author.id === myId && (m.embeds || []).length);
    const day = (m) => jstDate(Date.parse(m.timestamp));
    let msgs = [];
    try { msgs = JSON.parse((await db.getFlag('morning_msgs')) || '[]'); } catch (e) { msgs = []; }
    const add = own.filter((m) => day(m) === today && !msgs.some((x) => x[2] === m.id)).map((m) => [today, id, m.id]);
    if (add.length) { await db.setFlag('morning_msgs', JSON.stringify([...msgs, ...add])); res.kept += add.length; }
    const hit = own.filter((m) => day(m) < today);
    res.found[v] = hit.map((m) => `${day(m)} ${m.embeds[0].title || ''}`);
    if (dry) continue;
    for (const m of hit) if ((await deleteMessage(env, id, m.id, deps)) === 'ok') res.deleted += 1; else res.failed += 1;
  }
  return res;
}

// スレッドの投稿の番号と日時を読むだけ（中身は返さない）。展示の投稿の後片付けで、PC が番号を知るため
export async function listMessages(env, channelId, before, deps) {
  const r = await deps.fetch(`${API}/channels/${channelId}/messages?limit=100${before ? '&before=' + before : ''}`, { method: 'GET', headers: headers(env) });
  if (!r.ok) return { ok: false, status: r.status };
  return { ok: true, messages: (await r.json()).map((m) => ({ id: m.id, ts: m.timestamp, hook: !!m.webhook_id })) };
}
