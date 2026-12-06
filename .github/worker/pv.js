// コラムの記事が読まれた回数（2026-12-05 追加。ユーザー指定「コラムの終わりに読まれている記事」）
// 置き場所は速報と同じ Durable Object の別の箱（idFromName('pv')）。速報の 1分おきの処理（'main' の箱）とは混ざらない。
//   GET /pv/hit?id=<記事のID> … 1回数える（ページ側で、同じブラウザは同じ記事を1日1回まで）
//   GET /pv/top               … 直近30日で多い順 {updated, days, total, items:[{id, n}]}（上位30件）
// 日ごとに d:YYYYMMDD = {記事のID: 回数} で持ち、60日より前は消す。人の名前や IP などは記録しない。

const ID_RE = /^[a-z0-9-]{4,40}$/;   // 記事のID（make_top_page / column_beginner が作る形: c20261205-xxxxxx・b1523730・s9d0c-b198d8）
const DAYS = 30, KEEP = 60, MAX_IDS = 500;

function ymd(ms) {   // 日本時間の YYYYMMDD
  const d = new Date(ms + 9 * 3600e3);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate() + '';
}

export async function pv(storage, u, now = Date.now()) {
  const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json; charset=utf-8' } });
  if (u.pathname === '/pv/hit') {
    const id = (u.searchParams.get('id') || '').toLowerCase();
    if (!ID_RE.test(id)) return json({ ok: false }, 400);
    const k = 'd:' + ymd(now);
    const day = (await storage.get(k)) || {};
    if (!(id in day) && Object.keys(day).length >= MAX_IDS) return json({ ok: false }, 429);   // 作り話の ID で埋められないように
    day[id] = (day[id] || 0) + 1;
    await storage.put(k, day);
    // 古い日を消す（その日の最初の1回だけ見れば足りる）
    if (day[id] === 1 && Object.keys(day).length === 1) {
      const limit = 'd:' + ymd(now - KEEP * 86400e3);
      for (const key of (await storage.list({ prefix: 'd:' })).keys()) if (key < limit) await storage.delete(key);
    }
    return json({ ok: true });
  }
  if (u.pathname === '/pv/top') {
    const from = 'd:' + ymd(now - (DAYS - 1) * 86400e3);
    const sum = {};
    let total = 0;
    for (const [key, day] of await storage.list({ prefix: 'd:' })) {
      if (key < from) continue;
      for (const [id, n] of Object.entries(day)) { sum[id] = (sum[id] || 0) + n; total += n; }
    }
    const items = Object.entries(sum).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 30).map(([id, n]) => ({ id, n }));
    return json({ updated: new Date(now).toISOString(), days: DAYS, total, items });
  }
  return json({ ok: false }, 404);
}
