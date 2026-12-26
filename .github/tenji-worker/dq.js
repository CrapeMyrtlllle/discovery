// Discord の予約送信（管理ページの「Discordに送る」から。2026/12/18）。
// ページが {時刻, ウェブフックURL, 送る中身} を預け、Durable Object の alarm がその時刻に Discord へ送る。
// ウェブフックURLは送り終えたら消す。合言葉は X-Dct-Token（SHA-256 が DCT_HASH と同じとき）。
export const HOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d+)\/([\w-]+)\/?(?:\?thread_id=(\d+))?$/;
export const MAX_AHEAD = 7 * 86400 * 1000;   // 7日先まで
export const MAX_WAIT = 200;                  // 待っている予約の上限
export const KEEP_MS = 3 * 86400 * 1000;      // 送った・取り消した記録を残す期間
export const TRIES = 3;

const str = (v, n) => typeof v === 'string' && v.length <= n;

// 預かる中身を確かめて整える。だめなら { err }
export function clean(b, now) {
  if (!b || typeof b !== 'object') return { err: 'bad body' };
  const at = Number(b.at);
  if (!Number.isFinite(at) || at < now - 60 * 1000 || at > now + MAX_AHEAD) return { err: 'bad time' };
  if (!str(b.hook, 300) || !HOOK_RE.test(b.hook)) return { err: 'bad hook' };
  const p = b.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { err: 'bad payload' };
  const payload = { content: str(p.content, 2000) ? p.content : '', allowed_mentions: { parse: [] } };
  if (p.embeds !== undefined) {
    if (!Array.isArray(p.embeds) || p.embeds.length > 10) return { err: 'bad embeds' };
    payload.embeds = p.embeds;
  }
  if (!payload.content && !(payload.embeds && payload.embeds.length)) return { err: 'empty' };
  const body = JSON.stringify(payload);
  if (body.length > 16000) return { err: 'too large' };
  const keys = Array.isArray(b.keys) ? b.keys.filter((k) => str(k, 200)).slice(0, 10) : [];
  return { at: Math.round(at), hook: b.hook, body, title: str(b.title, 200) ? b.title : '', dest: str(b.dest, 40) ? b.dest : '', keys };
}

// 1件を Discord に送る。返すのは { ok, id, thread } か { ok:false, retryAfter?, status, err }
export async function sendOne(hook, body, title, fetchFn) {
  const m = HOOK_RE.exec(hook);
  if (!m) return { ok: false, status: 0, err: 'bad hook' };
  const base = `https://discord.com/api/v10/webhooks/${m[1]}/${m[2]}`, q = `?wait=true${m[3] ? '&thread_id=' + m[3] : ''}`;
  const post = (b) => fetchFn(base + q, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: b });
  let r = await post(body), j = await r.json().catch(() => ({})), forum = false;
  if (!r.ok && j && j.code === 220001) {   // フォーラムは題名が要る
    forum = true;
    r = await post(JSON.stringify({ ...JSON.parse(body), thread_name: (title || 'お知らせ').slice(0, 100) }));
    j = await r.json().catch(() => ({}));
  }
  if (r.ok) return { ok: true, id: String(j.id || ''), thread: m[3] || (forum ? String(j.channel_id || '') : '') };
  if (r.status === 429) return { ok: false, status: 429, retryAfter: Math.min(60, Number(j.retry_after) || 2) };
  return { ok: false, status: r.status, err: r.status === 404 || r.status === 401 ? '送り先のURLが無効' : `Discordに断られた（${r.status}）` };
}

// 時刻の来た予約を送り、行ごとの書き換えを返す（純粋に近い：送る口 send だけ外から）
export async function runDue(rows, now, send) {
  const ups = [];
  for (const x of rows) {
    let r;
    try { r = await send(x); } catch (e) { r = { ok: false, status: 0, err: '通信が切れた' }; }
    if (r.ok) ups.push({ id: x.id, state: 'sent', hook: '', res: JSON.stringify({ id: r.id, thread: r.thread }), done_at: now });
    else if (r.status === 429) ups.push({ id: x.id, at: now + r.retryAfter * 1000 });
    else if (x.tries + 1 < TRIES && (r.status === 0 || r.status >= 500)) ups.push({ id: x.id, tries: x.tries + 1, at: now + 60 * 1000 });
    else ups.push({ id: x.id, state: 'fail', hook: '', res: JSON.stringify({ err: r.err || '失敗' }), done_at: now });
  }
  return ups;
}
