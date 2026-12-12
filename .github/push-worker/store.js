// 通知の Worker の保存先（Durable Object 1つ・SQLite）。Db の口を SQLite で実装したもの（メモリ版は testutil.mjs の MemoryDb）。
// 表: subs（宛先）・books（予約）・favs（お気に入り）・alerts（条件で届く通知の設定）・sent（送った予約の札。id・key・消す時刻だけ。文面は残さない）・hits（回数の制限）・
// meta（毎朝の予約の記録 'daily'＝作った日付・元データの作成時刻・取りに行った時刻・ETag・続きの位置と作り直し待ちの宛先 id、
// 'day'＝今日の出走データの要る項目だけ（公開されているもの）。Worker の外には出さない）。
// 名前・メールは預からない。
// favs の形は Task 3（daily.js の毎朝の予約づくり）が読む: id, fav（登録番号の JSON 配列）, motor（"01-34" の JSON 配列）, lead（何分前）, auto（0/1）, updated_at。
import { handle, runCron, CRON_PATH, CRON_STALE_MS } from './index.js';
import { runDaily, rebuildFavs } from './daily.js';
import { runAlerts, runMi, rebuildMi } from './alerts.js';

// books.src に残せる値（ほかは 'page'）。'alert'・'mi' は条件で届く通知の予約（キーは <日付>-<英字3>-<R>#ex など）
export const BOOK_SRC = new Set(['page', 'daily', 'alert', 'mi']);

export class PushStore {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.sql = ctx.storage.sql;
    this.cronStartedAt = 0; // 送信中の Cron の開始時刻（0 は送信中でない）
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS subs (id TEXT PRIMARY KEY, sub TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS books (id TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL, created_at INTEGER NOT NULL, src TEXT NOT NULL DEFAULT 'page', PRIMARY KEY (id, key));
      CREATE INDEX IF NOT EXISTS books_at ON books (at);
      CREATE INDEX IF NOT EXISTS subs_upd ON subs (updated_at);
      CREATE TABLE IF NOT EXISTS favs (id TEXT PRIMARY KEY, fav TEXT NOT NULL, motor TEXT NOT NULL, lead INTEGER NOT NULL, auto INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sent (id TEXT NOT NULL, key TEXT NOT NULL, expire_at INTEGER NOT NULL, PRIMARY KEY (id, key));
      CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, ex INTEGER NOT NULL, tilt INTEGER NOT NULL, mae INTEGER NOT NULL, mi REAL, mk TEXT, lead INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fconds (id TEXT PRIMARY KEY, cond TEXT NOT NULL);
    `);
    // 2026/12/12 条件を3つ足した（inn＝インの展示5位以下 0/1・c23＝3コースが2コースより速い差・kado＝カドがカド受けより速い差。差は100分の1秒・0 はオフ）。
    // 前からある表には列を足す（あれば ALTER が失敗するだけ）
    for (const c of ['inn', 'c23', 'kado']) {
      try { this.sql.exec(`ALTER TABLE alerts ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`); } catch (e) { /* もうある */ }
    }
    // books.src: 'page'＝ページの予約・'daily'＝毎朝・お気に入りの予約・'alert'・'mi'＝条件で届く通知の予約（まだ一度もデプロイしていないので、古い表の作り直しは要らない）
  }

  async putSub(id, sub, nowMs) {
    this.sql.exec('INSERT INTO subs (id, sub, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET sub = excluded.sub, updated_at = excluded.updated_at', id, JSON.stringify(sub), nowMs, nowMs);
  }
  async getSub(id) {
    const r = this.sql.exec('SELECT sub FROM subs WHERE id = ?', id).toArray()[0];
    return r ? JSON.parse(r.sub) : null;
  }
  async countSubs() { return this.sql.exec('SELECT COUNT(*) AS n FROM subs').toArray()[0].n; }
  // 使った時刻（updated_at）を新しくする（/book・/favs・/list。/sub は putSub が新しくする）
  async touchSub(id, nowMs) { this.sql.exec('UPDATE subs SET updated_at = ? WHERE id = ?', nowMs, id); }
  // updated_at がこの時刻以前の宛先（長く使われていない）を、予約・お気に入り・送った札と一緒に消し、消した数を返す
  async delIdle(beforeMs) {
    const ids = this.sql.exec('SELECT id FROM subs WHERE updated_at <= ?', beforeMs).toArray().map((r) => r.id);
    for (const id of ids) await this.delAll(id);
    return ids.length;
  }
  // 宛先・予約・お気に入り・送った札をまとめて消す（解除・410/404）
  async delAll(id) {
    this.sql.exec('DELETE FROM books WHERE id = ?', id);
    this.sql.exec('DELETE FROM favs WHERE id = ?', id);
    this.sql.exec('DELETE FROM fconds WHERE id = ?', id);
    this.sql.exec('DELETE FROM alerts WHERE id = ?', id);
    this.sql.exec('DELETE FROM sent WHERE id = ?', id);
    this.sql.exec('DELETE FROM subs WHERE id = ?', id);
  }

  // 同じ id・key は上書き（同じレースの予約は1つ）
  async putBook(b) {
    this.sql.exec('INSERT OR REPLACE INTO books (id, key, at, title, body, url, created_at, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', b.id, b.key, b.at, b.title, b.body, b.url, b.created_at, BOOK_SRC.has(b.src) ? b.src : 'page');
  }
  async getBook(id, key) {
    const r = this.sql.exec('SELECT id, key, at, title, body, url, created_at, src FROM books WHERE id = ? AND key = ?', id, key).toArray()[0];
    return r ? { ...r } : null;
  }
  // at を渡すと、その時刻の予約のときだけ消す（送っているあいだに上書きされた新しい予約を消さないため）
  async delBook(id, key, at) {
    if (at === undefined) this.sql.exec('DELETE FROM books WHERE id = ? AND key = ?', id, key);
    else this.sql.exec('DELETE FROM books WHERE id = ? AND key = ? AND at = ?', id, key, at);
  }
  async hasBook(id, key) { return this.sql.exec('SELECT 1 AS x FROM books WHERE id = ? AND key = ?', id, key).toArray().length > 0; }
  // その宛先の予約の key・src（毎朝の予約の作り直し用）
  async listBooks(id) { return this.sql.exec('SELECT key, src FROM books WHERE id = ? ORDER BY key', id).toArray().map((r) => ({ key: r.key, src: r.src })); }
  async listKeys(id) { return this.sql.exec('SELECT key FROM books WHERE id = ? ORDER BY key', id).toArray().map((r) => r.key); }
  async countBooks(id) { return this.sql.exec('SELECT COUNT(*) AS n FROM books WHERE id = ?', id).toArray()[0].n; }
  async countAllBooks() { return this.sql.exec('SELECT COUNT(*) AS n FROM books').toArray()[0].n; }
  async dueBooks(nowMs, limit) {
    return this.sql.exec('SELECT id, key, at, title, body, url, created_at FROM books WHERE at <= ? ORDER BY at LIMIT ?', nowMs, limit).toArray().map((r) => ({ ...r }));
  }
  // at がこの時刻以前の予約を消し、消した数を返す（10分遅れの予約）
  async delLate(beforeMs) {
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM books WHERE at <= ?', beforeMs).toArray()[0].n;
    if (n > 0) this.sql.exec('DELETE FROM books WHERE at <= ?', beforeMs);
    return n;
  }

  // 送った予約の札（同じ key の予約し直しで二度届かないように）
  async markSent(id, key, expireAt) { this.sql.exec('INSERT OR REPLACE INTO sent (id, key, expire_at) VALUES (?, ?, ?)', id, key, expireAt); }
  async wasSent(id, key, nowMs) { return this.sql.exec('SELECT 1 AS x FROM sent WHERE id = ? AND key = ? AND expire_at > ?', id, key, nowMs).toArray().length > 0; }

  async putFavs(f) {
    this.sql.exec('INSERT OR REPLACE INTO favs (id, fav, motor, lead, auto, updated_at) VALUES (?, ?, ?, ?, ?, ?)', f.id, JSON.stringify(f.fav), JSON.stringify(f.motor), f.lead, f.auto ? 1 : 0, f.updated_at);
    // お気に入り条件(2026/12/12)は別の表 fconds に置く(無いときは消す)
    const fc = { c: Array.isArray(f.cond) ? f.cond : [], s: Array.isArray(f.scond) ? f.scond : [], mk: f.mk || null };
    if (fc.c.length || fc.s.length) this.sql.exec('INSERT OR REPLACE INTO fconds (id, cond) VALUES (?, ?)', f.id, JSON.stringify(fc));
    else this.sql.exec('DELETE FROM fconds WHERE id = ?', f.id);
  }
  async getFavs(id) {
    const r = this.sql.exec('SELECT f.id, f.fav, f.motor, f.lead, f.auto, f.updated_at, c.cond FROM favs f LEFT JOIN fconds c ON c.id = f.id WHERE f.id = ?', id).toArray()[0];
    return r ? favRow(r) : null;
  }
  async allFavs() { return this.sql.exec('SELECT f.id, f.fav, f.motor, f.lead, f.auto, f.updated_at, c.cond FROM favs f LEFT JOIN fconds c ON c.id = f.id').toArray().map(favRow); }
  async delFavs(id) { this.sql.exec('DELETE FROM favs WHERE id = ?', id); this.sql.exec('DELETE FROM fconds WHERE id = ?', id); }

  // 条件で届く通知の設定（alerts）。ex＝展示の差・tilt＝チルト・mae＝前づけ・mi＝機力指数のしきい値（会員だけ。null は使わない）・mk＝会員の印・lead＝何分前
  async putAlerts(a) {
    const n = (v) => (Number.isInteger(v) ? v : (v ? 1 : 0));
    this.sql.exec('INSERT OR REPLACE INTO alerts (id, ex, tilt, mae, mi, mk, lead, updated_at, inn, c23, kado) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', a.id, n(a.ex), a.tilt ? 1 : 0, a.mae ? 1 : 0, a.mi === null || a.mi === undefined ? null : a.mi, a.mk || null, a.lead, a.updated_at, a.inn ? 1 : 0, n(a.c23), n(a.kado));
  }
  async getAlerts(id) {
    const r = this.sql.exec('SELECT id, ex, tilt, mae, mi, mk, lead, updated_at, inn, c23, kado FROM alerts WHERE id = ?', id).toArray()[0];
    return r ? { ...r } : null;
  }
  async allAlerts() { return this.sql.exec('SELECT id, ex, tilt, mae, mi, mk, lead, updated_at, inn, c23, kado FROM alerts').toArray().map((r) => ({ ...r })); }
  async delAlerts(id) { this.sql.exec('DELETE FROM alerts WHERE id = ?', id); }

  // 毎朝の予約の記録（daily.js）。値は JSON にして持つ。無ければ null
  async getMeta(k) {
    const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return r ? JSON.parse(r.v) : null;
  }
  async setMeta(k, v) { this.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, JSON.stringify(v)); }

  // その窓（windowSec 秒）の中での回数を足して返す。窓が過ぎていたら 1 から数え直す（会員の Worker と同じ形）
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
  // 古い回数の記録と、期限の過ぎた送った札を消す（Cron から毎分）
  async sweep(nowMs, keepMs) {
    this.sql.exec('DELETE FROM hits WHERE start_ms <= ?', nowMs - keepMs);
    this.sql.exec('DELETE FROM sent WHERE expire_at <= ?', nowMs);
  }
  // 条件で届く通知だけを止めたとき（ALERTS_ENABLED="0"）: 条件の通知の予約（src 'alert'・'mi'）・条件の設定・機力指数・会員の印・読み取りの記録を消す。お気に入り・ページの予約・宛先は残す
  async wipeAlerts() {
    this.sql.exec("DELETE FROM books WHERE src IN ('alert', 'mi')");
    this.sql.exec('DELETE FROM alerts');
    this.sql.exec("DELETE FROM meta WHERE k IN ('mi_days', 'mikeys', 'mi_stamp', 'mi_done', 'mi_cursor', 'alerts_live', 'alerts_cursor')");
  }
  // 止めたとき: 預かったものを全部消す
  async wipe() {
    this.sql.exec('DELETE FROM books');
    this.sql.exec('DELETE FROM favs');
    this.sql.exec('DELETE FROM fconds');
    this.sql.exec('DELETE FROM alerts');
    this.sql.exec('DELETE FROM sent');
    this.sql.exec('DELETE FROM subs');
    this.sql.exec('DELETE FROM hits');
    this.sql.exec('DELETE FROM meta');
  }

  async fetch(req) {
    const deps = { fetch: (...a) => fetch(...a), now: Date.now };
    // 毎朝のお気に入りの予約（runCron が止めるスイッチのあとで呼ぶ。my/my_data.js を取りに行くのは数分に1回まで）
    deps.daily = (env, db, now) => runDaily(env, db, now, { fetch: deps.fetch });
    // 直前情報の条件で届く通知の予約（runCron が daily のあとで呼ぶ。ALERTS_ENABLED が "1" でなければ何もしない。速報は1分に最大2回取りに行く）
    deps.alerts = (env, db, now) => runAlerts(env, db, now, { fetch: deps.fetch });
    // 機力指数の通知（会員）: 全端末の作り直しは Cron の最後（runMi）、1台の分は /alerts の保存のあと（rebuildMi）
    deps.mi = (env, db, now) => runMi(env, db, now);
    deps.onAlerts = (db, row, now) => rebuildMi(db, row, now);
    // お気に入りが変わったら、その端末の今日の予約を手元のその日のデータで作り直す（データがまだ無ければ何もしない）
    deps.onFavs = (db, row, now) => rebuildFavs(db, row, now);
    if (new URL(req.url).pathname === CRON_PATH) {
      const t = Date.now();
      // 前の分の送信がまだ終わっていなければ重ねない（同じ予約を二度送らないため）。
      // ただし2分より前に始まったまま戻らない送信は止まったものとみなして進める（以後ずっと飛ばされないように）
      if (this.cronStartedAt && t - this.cronStartedAt < CRON_STALE_MS) return new Response(JSON.stringify({ busy: true }), { headers: { 'content-type': 'application/json; charset=utf-8' } });
      this.cronStartedAt = t;
      try {
        return new Response(JSON.stringify(await runCron(this.env, this, deps)), { headers: { 'content-type': 'application/json; charset=utf-8' } });
      } finally { if (this.cronStartedAt === t) this.cronStartedAt = 0; }
    }
    return handle(req, this.env, this, deps);
  }
}

// fconds の中身: 前の形(番組表の条件の配列)と今の形 {c, s, mk}
function fcOf(t) {
  let v = null; try { v = t ? JSON.parse(t) : null; } catch (e) { v = null; }
  if (Array.isArray(v)) return { cond: v, scond: [], mk: null };
  if (v && typeof v === 'object') return { cond: Array.isArray(v.c) ? v.c : [], scond: Array.isArray(v.s) ? v.s : [], mk: v.mk || null };
  return { cond: [], scond: [], mk: null };
}
function favRow(r) {
  return { id: r.id, fav: JSON.parse(r.fav), motor: JSON.parse(r.motor), lead: r.lead, auto: r.auto, updated_at: r.updated_at, ...fcOf(r.cond) };
}
