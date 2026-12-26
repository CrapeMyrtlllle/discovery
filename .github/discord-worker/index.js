// 中身の版（index.js 以外の .js）: 3de62f9c4a24e21a
// Discord の会員ロールの Worker（名前 discovery-discord・2026-12-10）。
// 今月（か来月）の会員パスワードを入れた人に「会員」ロールを付け、有効な月が過ぎたら毎日 0:45（日本時間）に外す。
// 設計書 docs\superpowers\specs\2026-12-10-discord-member-role-design.md
// パスワード・鍵・トークンの値は、ログにも返事にも出さない。
import { verifyDiscord } from './verify.js';
import { monthKeyJst, nextMonthKey, isMonthKey } from './keys.js';
import { judge, laterMonth, untilLabel } from './logic.js';
import { addRole, removeRole, postGuide, withRole } from './discord_api.js';
import { notifyOnce } from './notify.js';
import { aiInteraction, aiAdmin, AI_COMMAND } from './ai.js';
import { dbInteraction, dbAdmin, DB_COMMANDS } from './databank.js';
import { motorReply, rankReply, raceReply, motorChoices, componentReply, cleanMotors, cleanRanks, cleanVdata, registerCommand, createForumPosts, morningPost, updateForumPosts, retitlePosts, cleanMorning, listMessages, VENUES } from './motor.js';

export const MORNING_CRON = '0 22 * * *';   // 日本時間 7:00（wrangler.toml と同じ文字にする）
export const WINDOW_SEC = 3600;
export const MAX_WRONG = 5;               // 1人1時間の間違いの上限
export const GLOBAL_ALERT = 200;          // 全体で1時間にこれを超えたらスマホへ知らせる（止めない）
export const EXPIRE_BATCH = 40;           // 1回のロール外しで扱う人数（Workers の1回の外への通信の上限50より少なく）
const EXPIRE_AGAIN_MS = 2 * 60 * 1000;    // 残りがあれば2分後に続きを外す

export const MSG = {
  ok: (m) => `会員ロールを付けました（${m}月末まで）`,
  wrong: (n) => `パスワードが違います（あと${n}回）`,
  locked: '間違いが続いたため、1時間ほどあけてからお試しください',
  notReady: 'ただいま準備中です。しばらくしてからお試しください',
  roleFail: 'ロールを付けられませんでした。時間をおいてお試しください',
  otherGuild: 'このサーバーでは会員認証できません',
};
const HIT_KEEP_MS = 2 * 3600 * 1000;      // 回数の記録はこれより古いものを消す
const SWEEP_EVERY_MS = 30 * 60 * 1000;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
const text = (s, status = 200) => new Response(s, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

export async function safeEq(a, b) {
  const h = async (x) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(x))));
  const [x, y] = [await h(a), await h(b)];
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

async function isAdmin(req, env) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  return !!(env.ADMIN_TOKEN && m && (await safeEq(m[1], env.ADMIN_TOKEN)));
}

export async function handle(req, env, db, deps) {
  const url = new URL(req.url);
  const path = url.pathname;
  const now = deps.now();

  if (req.method === 'GET' && path === '/version') return text(env.VERSION || '');

  if (req.method === 'POST' && path === '/interactions') {
    const v = await verifyDiscord(req, env.DISCORD_PUBLIC_KEY);
    if (!v.ok) return text('', 401);
    let it;
    try { it = JSON.parse(v.body); } catch (e) { return text('', 400); }
    if (it.type === 1) return json({ type: 1 });
    return interaction(it, env, db, deps);
  }

  if (path === '/admin/passwords' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body;
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const cur = monthKeyJst(now);
    const keep = {};
    for (const [k, v] of Object.entries(body || {})) {
      if (isMonthKey(k) && k >= cur && typeof v === 'string' && v) keep[k] = v;
    }
    await db.putPasswords(keep);
    return json({ ok: true, months: Object.keys(keep).sort() });
  }

  if (path === '/status' && req.method === 'GET') {
    if (!(await isAdmin(req, env))) return text('', 401);
    const cur = monthKeyJst(now);
    const pw = await db.getPasswords();
    return json({
      members: await db.countMembers(cur),
      wrongLastHour: await db.peek('wrong:all', WINDOW_SEC),
      hasCur: !!pw[cur],
      hasNext: !!pw[nextMonthKey(cur)],
    });
  }

  return extraRoutes(req, path, env, db, deps);
}

// 本人にだけ見える返事
const reply = (content) => json({ type: 4, data: { content, flags: 64 } });

const MODAL = {
  type: 9,
  data: {
    custom_id: 'member_auth_modal', title: '会員認証',
    components: [{ type: 1, components: [{ type: 4, custom_id: 'pw', label: '会員パスワード', style: 1, min_length: 1, max_length: 50, required: true }] }],
  },
};

function modalValue(it, id) {
  for (const row of (it.data && it.data.components) || []) {
    for (const c of row.components || []) if (c.custom_id === id) return c.value || '';
  }
  return '';
}

// 認証の流れ（ボタン→入力欄→ロール）
async function interaction(it, env, db, deps) {
  const cid = it.data && it.data.custom_id;
  // 決めたサーバー（GUILD_ID）の外からのボタンは受け付けない
  if (it.type === 4 && it.guild_id !== env.GUILD_ID) return json({ type: 8, data: { choices: [] } });
  if ((it.type === 2 || it.type === 3 || it.type === 5) && it.guild_id !== env.GUILD_ID) return reply(MSG.otherGuild);
  // AI予想の画像（ai.js・2026-12-19）
  const ai = await aiInteraction(it, env, db, deps);
  if (ai) return json(ai);
  // データバンク（databank.js・2026-12-19）
  const dbk = await dbInteraction(it, env, db, deps);
  if (dbk) return json(dbk);
  // モーター照会（motor.js）。返事は本人にだけ見える
  const own = (data) => json({ type: 4, data: { ...data, flags: 64 } });
  const cmd = it.data && it.data.name;
  if (it.type === 2 && cmd === 'モーター') return own(await motorReply(it, db));
  if (it.type === 2 && cmd === 'ランキング') return own(await rankReply(it, db));
  if (it.type === 2 && cmd === 'レース') return own(await raceReply(it, db));
  if (it.type === 4 && cmd === 'モーター') return json({ type: 8, data: { choices: await motorChoices(it, db) } });
  if (it.type === 3 && cid && cid !== 'member_auth') {
    const r = await componentReply(it, db);
    if (!r) return text('', 400);
    return json(r.type === 7 ? r : { type: 4, data: { ...r.data, flags: 64 } });
  }
  if (it.type === 3 && cid === 'member_auth') return json(MODAL);
  if (it.type !== 5 || cid !== 'member_auth_modal') return text('', 400);

  const userId = String((it.member && it.member.user && it.member.user.id) || (it.user && it.user.id) || '');
  if (!userId) return text('', 400);
  const userKey = `wrong:${userId}`;
  if ((await db.peek(userKey, WINDOW_SEC)) >= MAX_WRONG) return reply(MSG.locked);

  const res = judge(modalValue(it, 'pw'), await db.getPasswords(), deps.now());
  if (res.ready === false) return reply(MSG.notReady);
  if (!res.ok) {
    const n = await db.hit(userKey, WINDOW_SEC);
    const all = await db.hit('wrong:all', WINDOW_SEC);
    if (all > GLOBAL_ALERT) {
      // 本人への返事を先に返す（Discord は3秒で返事が無いと失敗にする）。知らせは後ろで送る
      const p = notifyOnce(env, db, 'wrong', 'Discord 会員認証', `1時間の間違いが${GLOBAL_ALERT}回を超えました`, deps);
      if (deps.waitUntil) deps.waitUntil(p); else await p;
    }
    const left = MAX_WRONG - n;
    return reply(left > 0 ? MSG.wrong(left) : MSG.locked);
  }
  const roleEnv = await withRole(env, deps);
  if (!roleEnv || !(await addRole(roleEnv, userId, deps))) return reply(MSG.roleFail);
  const prev = await db.getMember(userId);
  const until = laterMonth(prev && prev.until, res.until);
  await db.putMember({ userId, until });
  return reply(MSG.ok(untilLabel(until)));
}

// 有効な月が過ぎた人のロールを外す（1回に EXPIRE_BATCH 人まで）。外せた・もういない人は台帳から消し、
// 失敗した人は残して次にまた試す。回数制限（429）に当たったらそこでやめる。left＝まだ残っている人数
export async function expireAll(env, db, deps) {
  const cur = monthKeyJst(deps.now());
  const res = { removed: 0, gone: 0, failed: 0, left: 0 };
  const expired = await db.listExpired(cur);
  if (!expired.length) return res;
  const roleEnv = await withRole(env, deps);
  if (!roleEnv) return { ...res, failed: expired.length, left: expired.length };
  for (const m of expired.slice(0, EXPIRE_BATCH)) {
    const r = await removeRole(roleEnv, m.userId, deps);
    if (r === 'limited') break;
    if (r === 'fail') { res.failed += 1; continue; }
    await db.delMember(m.userId);
    if (r === 'ok') res.removed += 1; else res.gone += 1;
  }
  res.left = (await db.listExpired(cur)).length;
  return res;
}

// 管理の口・内部の口
async function extraRoutes(req, path, env, db, deps) {
  // 定時実行（scheduled）から台帳の中へ渡すための道。外からの /internal/ は入口（default.fetch）で 404 にしている
  if (path === '/internal/expire' && req.method === 'POST') {
    const r = await expireAll(env, db, deps);
    console.log(`ロール外し: 外した ${r.removed}・もういない ${r.gone}・失敗 ${r.failed}・残り ${r.left}`);
    // 外せずに残った人（人数が多い・回数制限・失敗）は、少しあとにアラームで続ける。失敗だけが残るときは次の日の定時に任せる
    if (r.left > 0 && r.left > r.failed && deps.setAlarm) {
      await db.setFlag('expire_pending', '1');
      await deps.setAlarm(deps.now() + EXPIRE_AGAIN_MS);
    } else {
      await db.delFlag('expire_pending');
    }
    return json(r);
  }
  // AI予想の画像・一覧・チャンネルに置くボタン（PC の ai2\v2_discord_cmd.py が送る）
  if (path.startsWith('/admin/ai-') && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    const r = await aiAdmin(req, path, env, db, deps);
    return json(r.body, r.status);
  }
  // データバンクのカード・一覧・チャンネルに置くボタン（PC の discord_databank.py が送る）
  if (path.startsWith('/admin/databank') && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    const r = await dbAdmin(req, path, env, db, deps);
    return json(r.body, r.status);
  }
  // モーター照会の返事の文を置く（PC の discord_motor.py が毎晩送る）
  if (path === '/admin/motors' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body;
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const items = cleanMotors(body);
    let n = 0;
    for (const [v, ms] of Object.entries(items)) { await db.putMotors(v, ms); n += Object.keys(ms).length; }
    for (const [v, ks] of Object.entries(cleanRanks(body))) await db.putRanks(v, ks);
    let races = 0;
    if (body && body.vdata) {
      for (const [v, ks] of Object.entries(cleanVdata(body))) { await db.putVdata(v, ks); races += Object.keys(ks).filter((k) => k.startsWith('r')).length; }
      // vdata に入っていない場は前の日のレースが残らないよう空にする
      for (const v of VENUES) if (!(v in body.vdata)) await db.putVdata(v, {});
      await db.setFlag('race_date', String(body.race_date || ''));
    }
    if (n) await db.setFlag('motors_date', String((body && body.date) || ''));
    return json({ ok: true, venues: Object.keys(items).length, motors: n, races });
  }
  // 立ててある場ごとの投稿の最初の文（使い方）を今の POST_TEXT に書き換える
  if (path === '/admin/motor-forum-text' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    const forum = await db.getFlag('motor_forum');
    if (!forum) return json({ ok: false, error: 'フォーラムがまだありません' }, 400);
    return json({ ok: true, ...(await updateForumPosts(env, forum, deps)) });
  }
  // もう置いた毎朝の投稿の言葉を替える {pairs: [[前, 後]]}
  if (path === '/admin/motor-retitle' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body = {};
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const forum = await db.getFlag('motor_forum');
    const pairs = Array.isArray(body.pairs) ? body.pairs.filter((x) => Array.isArray(x) && x[0] && typeof x[1] === 'string') : [];
    if (!forum || !pairs.length) return text('', 400);
    return json({ ok: true, ...(await retitlePosts(env, forum, deps, pairs)) });
  }
  // 毎朝のランキングを今すぐ置く（確かめ用。force なら日付と1日1回の印を見ない）
  if (path === '/admin/morning' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body = {};
    try { body = await req.json(); } catch (e) { body = {}; }
    return json(await morningPost(env, db, deps, !!(body && body.force)));
  }
  if (path === '/internal/morning' && req.method === 'POST') {
    const r = await morningPost(env, db, deps);
    console.log(`毎朝のランキング: 前の日までの分を消した ${r.deleted}・置いた ${r.posted.length}・失敗 ${r.failed.length}${r.skipped ? '・' + r.skipped : ''}`);
    return json(r);
  }
  // 番号を覚える前に置いた毎朝のランキングの後片付け {venues: [場], dry: false で本当に消す}
  if (path === '/admin/morning-clean' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body;
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const forum = await db.getFlag('motor_forum');
    const only = Array.isArray(body.venues) ? body.venues.filter((v) => VENUES.includes(v)) : [];
    if (!forum || !only.length) return text('', 400);
    return json(await cleanMorning(env, db, forum, deps, only, body.dry !== false));
  }
  // スレッドの投稿の番号と日時を読むだけ {channel_id, before}
  if (path === '/admin/thread-messages' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body;
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const id = String(body.channel_id || '');
    const before = String(body.before || '');
    if (!/^\d{5,25}$/.test(id) || (before && !/^\d{5,25}$/.test(before))) return text('', 400);
    return json(await listMessages(env, id, before, deps));
  }
  // 「/モーター」をこのサーバーに登録する（1回だけ。直したらもう一度）
  if (path === '/admin/register-commands' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    return (await registerCommand(env, deps, [AI_COMMAND, ...DB_COMMANDS])) ? json({ ok: true }) : json({ ok: false }, 502);
  }
  // フォーラムの ID を覚え、場ごとの投稿を24本立てる（posts:false なら ID を覚えるだけ）
  if (path === '/admin/motor-forum' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    let body;
    try { body = await req.json(); } catch (e) { return text('', 400); }
    const id = String((body && body.forum_id) || '');
    if (!/^\d{5,25}$/.test(id)) return text('', 400);
    await db.setFlag('motor_forum', id);
    const only = Array.isArray(body.venues) ? body.venues.map(String) : null;
    const made = body.posts === false ? [] : await createForumPosts(env, id, deps, only);
    return json({ ok: true, posts: made.length, made });
  }
  if (path === '/admin/post-guide' && req.method === 'POST') {
    if (!(await isAdmin(req, env))) return text('', 401);
    return (await postGuide(env, deps)) ? json({ ok: true }) : json({ ok: false }, 502);
  }
  return text('', 404);
}

// 台帳（Durable Object 1つ・SQLite）。口は testutil.mjs の MemoryDb と同じ
export class DiscordStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passwords (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, until TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS flags (key TEXT PRIMARY KEY, val TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS motors (venue TEXT NOT NULL, no INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (venue, no));
      CREATE TABLE IF NOT EXISTS ranks (venue TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (venue, kind));
      CREATE TABLE IF NOT EXISTS vdata (venue TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (venue, key));
      CREATE TABLE IF NOT EXISTS aishots (date TEXT NOT NULL, venue TEXT NOT NULL, rno INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (date, venue, rno));
      CREATE TABLE IF NOT EXISTS dbcards (kind TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, key));
      CREATE TABLE IF NOT EXISTS dbshots (reg TEXT NOT NULL, k TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (reg, k));
    `);
  }
  async getPasswords() {
    const r = this.sql.exec('SELECT body FROM passwords WHERE id = 1').toArray()[0];
    return r ? JSON.parse(r.body) : {};
  }
  async putPasswords(obj) {
    this.sql.exec('INSERT OR REPLACE INTO passwords (id, body) VALUES (1, ?)', JSON.stringify(obj));
  }
  async getMember(userId) {
    const r = this.sql.exec('SELECT user_id, until FROM members WHERE user_id = ?', userId).toArray()[0];
    return r ? { userId: r.user_id, until: r.until } : null;
  }
  async putMember(m) {
    this.sql.exec('INSERT OR REPLACE INTO members (user_id, until) VALUES (?, ?)', m.userId, m.until);
  }
  async delMember(userId) {
    this.sql.exec('DELETE FROM members WHERE user_id = ?', userId);
  }
  async listExpired(cur) {
    return this.sql.exec('SELECT user_id, until FROM members WHERE until < ? ORDER BY user_id', cur).toArray()
      .map((r) => ({ userId: r.user_id, until: r.until }));
  }
  async countMembers(cur) {
    return this.sql.exec('SELECT COUNT(*) AS n FROM members WHERE until >= ?', cur).toArray()[0].n;
  }
  async hit(key, windowSec) {
    const t = Date.now();
    const r = this.sql.exec('SELECT start_ms, n FROM hits WHERE key = ?', key).toArray()[0];
    if (!r || t - r.start_ms >= windowSec * 1000) {
      this.sql.exec('INSERT OR REPLACE INTO hits (key, start_ms, n) VALUES (?, ?, 1)', key, t);
      return 1;
    }
    this.sql.exec('UPDATE hits SET n = n + 1 WHERE key = ?', key);
    return r.n + 1;
  }
  async peek(key, windowSec) {
    const r = this.sql.exec('SELECT start_ms, n FROM hits WHERE key = ?', key).toArray()[0];
    return !r || Date.now() - r.start_ms >= windowSec * 1000 ? 0 : r.n;
  }
  async getFlag(key) {
    const r = this.sql.exec('SELECT val FROM flags WHERE key = ?', key).toArray()[0];
    return r ? r.val : null;
  }
  async setFlag(key, val) {
    this.sql.exec('INSERT OR REPLACE INTO flags (key, val) VALUES (?, ?)', key, String(val));
  }
  async delFlag(key) {
    this.sql.exec('DELETE FROM flags WHERE key = ?', key);
  }
  // モーター照会の返事の文（場ごとに丸ごと入れ替える）
  async putMotors(venue, ms) {
    this.sql.exec('DELETE FROM motors WHERE venue = ?', venue);
    for (const [no, body] of Object.entries(ms)) this.sql.exec('INSERT INTO motors (venue, no, body) VALUES (?, ?, ?)', venue, Number(no), body);
  }
  async putRanks(venue, ks) {
    this.sql.exec('DELETE FROM ranks WHERE venue = ?', venue);
    for (const [k, body] of Object.entries(ks)) this.sql.exec('INSERT INTO ranks (venue, kind, body) VALUES (?, ?, ?)', venue, k, body);
  }
  async putVdata(venue, ks) {
    this.sql.exec('DELETE FROM vdata WHERE venue = ?', venue);
    for (const [k, body] of Object.entries(ks)) this.sql.exec('INSERT INTO vdata (venue, key, body) VALUES (?, ?, ?)', venue, k, body);
  }
  async getVdata(venue, key) {
    const r = this.sql.exec('SELECT body FROM vdata WHERE venue = ? AND key = ?', venue, key).toArray()[0];
    return r ? r.body : null;
  }
  async getRank(venue, kind) {
    const r = this.sql.exec('SELECT body FROM ranks WHERE venue = ? AND kind = ?', venue, kind).toArray()[0];
    return r ? r.body : null;
  }
  // AI予想の画像（PNG）
  async putAiShot(date, venue, rno, buf) {
    this.sql.exec('INSERT OR REPLACE INTO aishots (date, venue, rno, body) VALUES (?, ?, ?, ?)', date, venue, rno, buf);
  }
  async getAiShot(date, venue, rno) {
    const r = this.sql.exec('SELECT body FROM aishots WHERE date = ? AND venue = ? AND rno = ?', date, venue, rno).toArray()[0];
    return r ? r.body : null;
  }
  async countAiShots(date) {
    return this.sql.exec('SELECT COUNT(*) AS n FROM aishots WHERE date = ?', date).toArray()[0].n;
  }
  async keepAiShots(date) {
    this.sql.exec('DELETE FROM aishots WHERE date <> ?', date);
  }
  // データバンクのカード（kind＝r 選手・v 場）
  async putCards(cs) {
    for (const [kind, key, body] of cs) this.sql.exec('INSERT OR REPLACE INTO dbcards (kind, key, body) VALUES (?, ?, ?)', kind, key, body);
  }
  async getCard(kind, key) {
    const r = this.sql.exec('SELECT body FROM dbcards WHERE kind = ? AND key = ?', kind, key).toArray()[0];
    return r ? r.body : null;
  }
  async keepCards(kind, keys) {
    const keep = new Set(keys);
    for (const r of this.sql.exec('SELECT key FROM dbcards WHERE kind = ?', kind).toArray()) if (!keep.has(r.key)) this.sql.exec('DELETE FROM dbcards WHERE kind = ? AND key = ?', kind, r.key);
  }
  // データバンクの選手の画像（k＝a 能力・c 成績・l 負け方と出目・r 直近の走）
  async putShots(ss) {
    for (const [reg, k, buf] of ss) this.sql.exec('INSERT OR REPLACE INTO dbshots (reg, k, body) VALUES (?, ?, ?)', reg, k, buf);
  }
  async getShot(reg, k) {
    const r = this.sql.exec('SELECT body FROM dbshots WHERE reg = ? AND k = ?', reg, k).toArray()[0];
    return r ? r.body : null;
  }
  async countShots() {
    return this.sql.exec('SELECT COUNT(*) AS n FROM dbshots').toArray()[0].n;
  }
  async clearShots() {
    this.sql.exec('DELETE FROM dbshots');
  }
  async hasShot(reg) {
    return this.sql.exec("SELECT 1 AS x FROM dbshots WHERE reg = ? AND k = 'a'", reg).toArray().length > 0;
  }
  async keepShots(regs) {
    const keep = new Set(regs);
    for (const r of this.sql.exec("SELECT DISTINCT reg FROM dbshots WHERE reg NOT LIKE 'k:%'").toArray()) if (!keep.has(r.reg)) this.sql.exec('DELETE FROM dbshots WHERE reg = ?', r.reg);
  }
  // ランキングの画像（reg＝k:種類・k＝日付|場）。その日の分だけ残す
  async keepRankShots(date) {
    this.sql.exec("DELETE FROM dbshots WHERE reg LIKE 'k:%' AND k NOT LIKE ?", `${date}|%`);
  }
  async getMotor(venue, no) {
    const r = this.sql.exec('SELECT body FROM motors WHERE venue = ? AND no = ?', venue, no).toArray()[0];
    return r ? r.body : null;
  }
  // 古い回数の記録を消す（知らせの印 flags は1日1行なので残す）
  sweep(nowMs) {
    this.sql.exec('DELETE FROM hits WHERE start_ms <= ?', nowMs - HIT_KEEP_MS);
  }
  deps() {
    return {
      fetch: (...a) => fetch(...a), now: Date.now,
      waitUntil: this.ctx.waitUntil ? (p) => this.ctx.waitUntil(p) : null,
      setAlarm: (t) => this.ctx.storage.setAlarm(t),
    };
  }
  // アラーム：掃除と、ロール外しの続き（expire_pending）
  async alarm() {
    this.sweep(Date.now());
    if (await this.getFlag('expire_pending')) {
      await handle(new Request('https://internal/internal/expire', { method: 'POST' }), this.env, this, this.deps());
    }
    const pending = await this.getFlag('expire_pending');
    const left = this.sql.exec('SELECT COUNT(*) AS n FROM hits').toArray()[0];
    if (!pending && left && left.n > 0) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }
  async fetch(req) {
    try { if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS); } catch (e) { console.log('掃除のアラームを置けませんでした'); }
    return handle(req, this.env, this, this.deps());
  }
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname.startsWith('/internal/')) return text('', 404);
    const stub = env.STORE.get(env.STORE.idFromName('main'));
    return stub.fetch(req);
  },
  // 毎日 日本時間 0:45＝ロール外し、7:00＝毎朝のランキング（wrangler.toml の crons）
  async scheduled(event, env, ctx) {
    const stub = env.STORE.get(env.STORE.idFromName('main'));
    const path = event && event.cron === MORNING_CRON ? '/internal/morning' : '/internal/expire';
    ctx.waitUntil(stub.fetch(new Request('https://internal' + path, { method: 'POST' })));
  },
};
