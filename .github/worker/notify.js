// 見張り役（ntfy）と Discord の送る係（段4。2026-12-01）。
// live\live_health.py と live\discord_send.py を JavaScript に移したもの。決まり・文面は同じ（Python 側の説明が正。直したら両方そろえる）。
// env.SEND が "1" のときだけ本当に送る。それ以外は練習モード（送ったつもりで記録だけ。GitHub Actions 側と二重に送らないため）。
// 練習モードで「送ったつもり」のものは状態の shadow に残す（/status で見られる。本文は残さない）。

const SITE = 'https://discovery-kyotei.com/';
const NOTE_MAGAZINE = 'https://note.com/crapemyrtlllle/m/m94b1c236424e';   // コラム
const NOTE_DAILY_MAG = 'https://note.com/discovery_kyotei/m/m4bbe9c2ffd8d';  // 総まとめ専用アカウントの Dairy Report
const UA = 'DiscoveryNotice (discovery-kyotei.com, 1.0)';
const DETECT_EVERY = 600, MAX_SEND = 6;
const NIGHTLY_FROM = 7, LIVE_START_AFTER_FIRST_MIN = 20, LIVE_END_AFTER_LAST_MIN = 15, LIVE_STALE_MIN = 30, LIVE_RENOTIFY_MIN = 60;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const live = env => String(env.SEND || '') === '1';
function shadow(st, kind, id) {   // 練習モードの記録(新しい50件)
  const s = st.shadow = st.shadow || [];
  s.push(`${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16)} ${kind} ${id}`);
  st.shadow = s.slice(-50);
}

// ---------- 見張り役(live_health.py) ----------
async function ntfy(env, st, title, message, priority = 4, tags = ['warning']) {
  if (!live(env)) { shadow(st, 'ntfy', title); return true; }
  const topic = String(env.NTFY_TOPIC || '').trim();
  if (!topic) return false;
  try {
    const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, title, message, priority, tags, click: SITE }) });
    return r.ok;
  } catch (e) { return false; }
}
function deadlines(res, ymd, atJst) {
  const hm = [];
  for (const v of Object.values((res || {}).venues || {})) for (const t of v.deadlines || []) if (/^\d{1,2}:\d{2}$/.test(String(t).trim())) hm.push(String(t).trim().padStart(5, '0'));
  if (!hm.length) return null;
  hm.sort();
  return [atJst(ymd, hm[0]), atJst(ymd, hm[hm.length - 1])];
}
export async function health(env, st, now, res, latest, atJst) {
  const h = st.health = st.health || {};
  const today = `${now.ymd.slice(0, 4)}-${now.ymd.slice(4, 6)}-${now.ymd.slice(6)}`;
  const md = `${now.ymd.slice(4, 6)}/${now.ymd.slice(6)}`;
  // 1. 夜間の公開: 7時を過ぎても公開トップの「更新 YYYY/MM/DD」が今日でなければ1日1回
  if (now.hour >= NIGHTLY_FROM && Object.keys((res || {}).venues || {}).length && ![today, 'ok ' + today].includes(h.nightly)) {
    try {
      const html = await (await fetch(`${SITE}?t=${Math.floor(now.ms / 1000)}`, { headers: { 'User-Agent': 'live-health' } })).text();
      const m = html.match(/更新 (\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2})/);
      if (m && `${m[1]}${m[2]}${m[3]}` === now.ymd) h.nightly = 'ok ' + today;
      else {
        const shown = m ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}` : '読み取れない';
        if (await ntfy(env, st, '夜間の公開が終わっていません（Cloudflare から）',
          `${now.hm} になっても、公開トップの更新が今日（${md}）になっていません（表示：${shown}）。パソコンが切れているか、夜の処理が止まっています。日中の速報は動いています。`)) h.nightly = today;
      }
    } catch (e) { /* 次の回に */ }
  }
  // 2. 速報: 最初の締切+20分〜最終締切+15分のあいだ、latest の updated が30分以上前なら(60分おきに知らせ直し・戻ったら1回)
  const lv = h.live = h.live || {};
  const dl = deadlines(res, now.ymd, atJst);
  if (!dl || now.ms < dl[0] + LIVE_START_AFTER_FIRST_MIN * 60e3 || now.ms > dl[1] + LIVE_END_AFTER_LAST_MIN * 60e3 || !latest) return;
  const upd = Date.parse(latest.updated);
  if (isNaN(upd)) return;
  const sameDay = String(latest.date) === now.ymd, age = (now.ms - upd) / 60e3;
  const hmOf = ms => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
  if (sameDay && age < LIVE_STALE_MIN) {
    if (lv.down && await ntfy(env, st, '速報が戻りました（Cloudflare から）', `最終更新 ${hmOf(upd)}`, 3, ['white_check_mark'])) { delete lv.down; delete lv.notified; }
    return;
  }
  if (lv.notified && now.ms - Date.parse(lv.notified) < LIVE_RENOTIFY_MIN * 60e3) return;
  const why = sameDay ? `最終更新 ${hmOf(upd)}（${Math.floor(age)}分前）` : `日付が ${latest.date} のまま`;
  // notified は live_health.py と同じ ISO の文字列(PC の health_watch.py が health_state.json で読み、二重に送らない)
  if (await ntfy(env, st, '速報が止まっています（Cloudflare から）', why + '。取得元から取れていません（断られている・不調）。')) { lv.down = true; lv.notified = now.iso.slice(0, 16) + '+09:00'; }
}

// ---------- Discord の送る係(discord_send.py) ----------
const hexBytes = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const b64Bytes = s => Uint8Array.from(atob(s.replace(/\s+/g, '')), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hmac(key, data) { return new Uint8Array(await crypto.subtle.sign('HMAC', key, data)); }
// make_ex21.decrypt と同じ(base64(nonce16 + tag16 + 暗号文)・HMAC-SHA256 の鍵の流れ)
async function decrypt(text, keyBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const raw = b64Bytes(text), nonce = raw.slice(0, 16), tag = raw.slice(16, 32), ct = raw.slice(32);
  const want = (await hmac(key, cat(new TextEncoder().encode('tag'), nonce, ct))).slice(0, 16);
  if (want.some((x, i) => x !== tag[i])) throw new Error('鍵が違うか、壊れています');
  const out = new Uint8Array(ct.length);
  for (let blk = 0; blk * 32 < ct.length; blk++) {
    const ks = await hmac(key, cat(nonce, new Uint8Array([blk >>> 24 & 255, blk >>> 16 & 255, blk >>> 8 & 255, blk & 255])));
    for (let j = 0; j < 32 && blk * 32 + j < ct.length; j++) out[blk * 32 + j] = ct[blk * 32 + j] ^ ks[j];
  }
  return out;
}
async function gunzip(bytes) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); }
// サイトのファイル(dq/ は PC の discord_queue.py が置き、Cloudflare にも配信される)
async function siteFile(path) {
  try { const r = await fetch(`${SITE}${path}?t=${Date.now()}`, { headers: { 'User-Agent': UA } }); return r.ok ? r.text() : null; } catch (e) { return null; }
}
async function post(url, content, files = [], { threadId, threadName, silent } = {}) {
  if (threadId) url += (url.includes('?') ? '&' : '?') + `thread_id=${threadId}`;
  const msg = { content, allowed_mentions: { parse: [] } };
  if (silent) msg.flags = 4096;
  if (threadName && !threadId) msg.thread_name = threadName.slice(0, 100);
  for (let a = 0; a < 2; a++) {
    let r;
    if (files.length) {
      const fd = new FormData();
      fd.append('payload_json', JSON.stringify(msg));
      files.forEach(([n, b], i) => fd.append(`files[${i}]`, new Blob([b], { type: 'image/png' }), n));
      r = await fetch(url, { method: 'POST', body: fd, headers: { 'User-Agent': UA } });
    } else r = await fetch(url, { method: 'POST', body: JSON.stringify(msg), headers: { 'User-Agent': UA, 'Content-Type': 'application/json' } });
    if (r.status === 429) { let w = 2; try { w = (await r.json()).retry_after || 2; } catch (e) { /* */ } await sleep(Math.min(w, 30) * 1000 + 500); continue; }
    return r.ok;
  }
  return false;
}
async function rss(url) {
  const x = await (await fetch(url.replace(/\/$/, '') + '/rss', { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
  const un = s => (s || '').replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim();
  return [...x.matchAll(/<item\b[\s\S]*?<\/item>/g)].map(m => {
    const it = m[0];
    return [un((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1]), un((it.match(/<link>([\s\S]*?)<\/link>/) || [])[1])];
  });
}
const unescapeHtml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&');
async function detect(now) {
  const out = {};
  const M = +now.ymd.slice(4, 6), D = +now.ymd.slice(6);
  try {
    const head = new RegExp(`^${M}/${D}(\\([^)]*\\))?のボートレース総まとめ`);   // 曜日つきも拾う
    // 総まとめも 2026/12/31 から更新案内(notice)でなく note・コラムのチャンネルへ
    out.daily = (await rss(NOTE_DAILY_MAG)).filter(([t, ln]) => head.test(t) && ln).slice(0, 1)
      .map(([t, ln]) => [`daily:${now.ymd}`, 'column', `📝 note を更新しました：${t}\n${ln}`]);
  } catch (e) { /* 読めなかった種類は入れない */ }
  try {
    out.notecol = (await rss(NOTE_MAGAZINE)).slice(0, 6).filter(([t, ln]) => t && ln)
      .map(([t, ln]) => [`note:${ln}`, 'column', `📝 note にコラムを出しました：${t}\n${ln}`]);
  } catch (e) { /* */ }
  try {
    const page = SITE + 'column/';
    const h = await (await fetch(page, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
    const seen = {};
    for (const m of h.matchAll(/<a (?:class="cl-c" )?href="([^"/#.]+)\/" data-t="([^"]*)"/g)) seen[m[1]] = m[2];   // 同じ記事は後のものが残る(Python の dict と同じ)
    out.col = Object.entries(seen).map(([aid, t]) => [`col:${aid}`, 'column', `📖 Discovery のコラムを更新しました：${unescapeHtml(t.replace(/<[^>]+>/g, '')).trim()}\n${page}${aid}/`]);
  } catch (e) { /* */ }
  return out;
}
export const _test = { decrypt, gunzip, rss, detect };   // 手元の確かめ用
const tOf = ms => new Date(ms + 9 * 3600e3).toISOString().slice(0, 16);   // "YYYY-MM-DDTHH:MM"(日本時間)

// st は Discord の状態(discord_sent.json と同じ形: sent, seen, detect_at, hit_done)。getResults(日付) は自分の results
export async function discord(env, st, now, getResults) {
  let conf = {};
  try { conf = JSON.parse(env.DISCORD_CONF || '{}'); } catch (e) { conf = {}; }
  if (!conf.key || !conf.hooks) return 'DISCORD_CONF なし';
  const key = hexBytes(conf.key), hooks = conf.hooks, isLive = live(env);
  const sent = st.sent = st.sent || {}, seen = new Set(st.seen || []);
  const t = tOf(now.ms);
  let n = 0;
  // 1) 送る予定の一覧
  let items = [];
  const q = await siteFile('dq/q.txt');
  if (q) { try { items = JSON.parse(new TextDecoder().decode(await gunzip(await decrypt(q.trim(), key)))); } catch (e) { items = []; } }
  for (const x of items) {
    if (x.id in sent || !(x.at <= t && t < x.until) || n >= MAX_SEND) continue;
    let ok = false;
    if (!isLive) { shadow(st, 'discord', x.id); ok = true; }
    else {
      const url = hooks[x.ch];
      if (url) {
        const files = [];
        let bad = false;
        for (const [i, nm] of (x.imgs || []).entries()) {
          const b = await siteFile(`dq/${nm}`);
          if (b == null) { bad = true; break; }
          files.push([`slit_${i + 1}.png`, await decrypt(b.trim(), key)]);
        }
        if (!bad) ok = x.thread_id ? await post(url, x.text, files, { threadId: x.thread_id })
          : (await post(url, x.text, files)) || (!!x.thread_name && await post(url, x.text, files, { threadName: x.thread_name }));
      }
    }
    if (ok) { sent[x.id] = t; n++; if (isLive) await sleep(1000); }
  }
  // 1b) AI予想の的中報告(通知を鳴らさない)
  const done = st.hit_done = st.hit_done || {};
  const cache = {};
  for (const x of items) {
    const h = x.hit;
    if (x.ch !== 'ai' || !h || !(x.id in sent) || x.id in done) continue;
    if (!(h.date in cache)) cache[h.date] = await getResults(h.date);
    const r = ((((cache[h.date] || {}).venues || {})[h.jcd] || {}).races || {})[String(h.r)];
    if (!r || !r.done || r.status !== '確定') continue;
    const t3 = (r.pay || {})['3t'] || [];
    if (!t3.length) { done[x.id] = t; continue; }
    const tri = String(t3[0][0]), yenv = t3[0][1];
    const mainHit = (h.tickets || []).includes(tri), sujiHit = (h.suji || []).includes(tri);
    if (mainHit || sujiHit) {
      const lab = mainHit && sujiHit ? 'AI予想・スジ型' : (mainHit ? 'AI予想' : 'スジ型');
      const yenS = typeof yenv === 'number' ? `${yenv.toLocaleString('en-US')}円` : '';
      const text = `的中｜${h.title}　3連単 ${tri}　${yenS}（${lab}）`;
      if (!isLive) shadow(st, 'hit', x.id);
      else { if (!(hooks.ai && await post(hooks.ai, text, [], { silent: true }))) continue; n++; await sleep(1000); }
    }
    done[x.id] = t;
  }
  const lim3 = tOf(now.ms - 3 * 86400e3);
  st.hit_done = Object.fromEntries(Object.entries(done).filter(([, v]) => v >= lim3));
  // 2) PC が無くても見つけられるもの(10分おき)
  if (Date.now() / 1000 - (st.detect_at || 0) >= DETECT_EVERY) {
    for (const [kind, found] of Object.entries(await detect(now))) {
      const init = `初回:${kind}`;
      if (!seen.has(init)) { seen.add(init); found.forEach(([k]) => seen.add(k)); continue; }
      for (const [k, ch, text] of found) {
        if (seen.has(k) || n >= MAX_SEND) continue;
        let ok = false;
        if (!isLive) { shadow(st, 'discord', k); ok = true; }
        else if (hooks[ch]) ok = (await post(hooks[ch], text)) || (await post(hooks[ch], text, [], { threadName: text.split('\n')[0] }));
        if (ok) { seen.add(k); n++; if (isLive) await sleep(1000); }
      }
    }
    st.detect_at = Date.now() / 1000;
  }
  st.sent = Object.fromEntries(Object.entries(sent).filter(([, v]) => v >= lim3));
  st.seen = [...seen].sort().slice(-500);
  return `${isLive ? '送った' : '練習・送ったつもり'} ${n}件`;
}
