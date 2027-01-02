// Discovery サービスワーカー(discovery-pwa-v1)
// 保存するのは offline.html とアイコンだけ。HTML・データ(JS/JSON)は毎回ネットから取る。
// 受け持つのは同じドメインの「ページの移動」だけ。ほかのリクエストは触らない。
const VERSION = 'discovery-pwa-v1';
const CACHE = VERSION;
const PRECACHE = ['/offline.html', '/img/icon-192.png', '/img/icon-512.png'];

// offline.html が保存されていないときの最低限の画面
const OFFLINE_FALLBACK = () => new Response(
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Discovery</title>'
  + '<body style="margin:0;background:#0b1a3a;color:#fff;font-family:sans-serif;text-align:center;padding:30vh 24px 0">'
  + '<h1 style="font-size:22px">つながっていません</h1><p>電波のよいところで、もう一度開いてください。</p>',
  { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

self.addEventListener('install', (e) => {
  // 配信元が /offline.html → /offline と転送するので、転送の印のない形にして保存する
  // (転送された応答はページの移動の答えに使えないため。2026/12/04)
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(PRECACHE.map((u) =>
    fetch(u).then((r) => {
      if (!r.ok) throw new Error(u);
      if (!r.redirected) return c.put(u, r);
      return r.blob().then((b) => c.put(u, new Response(b, { status: 200, headers: r.headers })));
    })
  ))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.mode !== 'navigate') return;
  if (new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req).catch(() => caches.open(CACHE).then((c) => c.match('/offline.html')).then((r) => r || OFFLINE_FALLBACK()))
  );
});

// ---- 直接の通知(push_conf.PUSH_ON のときだけ。2026/12/05) ----
function pushCanon(k) {
  if (typeof k !== 'string') return '';
  const m = /^(\d{8})-(\d{8})([A-Z]{3})(\d{2})$/.exec(k);
  return m && m[1] === m[2] ? m[1] + '-' + m[3] + '-' + (+m[4]) : k;
}
function pushUrl(u) {
  try {
    const x = new URL(typeof u === 'string' && u ? u : '/', self.location.origin);
    if (x.origin === self.location.origin) return x.href;
  } catch (_) {}
  return new URL('/', self.location.origin).href;
}

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = {}; }
  if (!d || typeof d !== 'object') d = {};
  const title = typeof d.title === 'string' && d.title ? d.title : 'Discovery';
  const opt = { body: typeof d.body === 'string' ? d.body : '', icon: '/img/icon-192.png', data: { url: pushUrl(d.url) } };
  const tag = pushCanon(d.key);
  if (tag) opt.tag = tag;
  e.waitUntil(self.registration.showNotification(title, opt));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // 毎回 ?pn=時刻 を付けて、ページごと新しく読み込む(2026/12/15)。# だけの移動や「前に出すだけ」だと、
  // 番組表の中で別のレースへ移ったあとや、前の日の画面が残っているときに、違うレースが出たままになるため
  const x = new URL(pushUrl(e.notification.data && e.notification.data.url));
  x.searchParams.set('pn', String(Date.now()));
  const url = x.href;
  // 同じドメインの窓があればそこでそのページへ(アプリが二重に開かない)。無ければ新しく開く
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) {
      if ('navigate' in c && 'focus' in c && new URL(c.url).origin === self.location.origin) {
        return c.focus().then((w) => (w || c).navigate(url)).catch(() => self.clients.openWindow(url));
      }
    }
    return self.clients.openWindow(url);
  }));
});
