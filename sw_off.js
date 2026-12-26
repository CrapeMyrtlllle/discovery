// Discovery サービスワーカーを止める版(自分を消して、保存を全部消す)
// これを sw.js として置くと、開いたことのある端末で元に戻る。
self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const ks = await caches.keys();
    await Promise.all(ks.map((k) => caches.delete(k)));
    await self.registration.unregister();
    const cs = await self.clients.matchAll({ type: 'window' });
    cs.forEach((c) => { try { c.navigate(c.url); } catch (_) {} });
  })());
});
