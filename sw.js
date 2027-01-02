'use strict';
/* Tiene l'app sul telefono (si apre senza rete) e serve i video decifrati a pezzi. */
const V = 'quaderno-13';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'link.js', 'gallery.js', 'guard.js', 'pack.js', 'zip.js', 'worker.js', 'lib/jsQR.js', 'lib/qrcode.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))));
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== V && k.startsWith('quaderno-')) await caches.delete(k);
  await clients.claim();
})()));
self.addEventListener('message', e => { if (e.data === 'attiva') self.skipWaiting(); });
const ask = (client, msg) => new Promise((ok, no) => {
  const c = new MessageChannel(), t = setTimeout(() => no(new Error('timeout')), 20000);
  c.port1.onmessage = e => { clearTimeout(t); e.data.err ? no(new Error(e.data.err)) : ok(e.data); };
  client.postMessage(msg, [c.port2]);
});
async function stream(e, id) {
  const client = (e.clientId && await clients.get(e.clientId)) || (await clients.matchAll())[0];
  if (!client) return new Response('', { status: 503 });
  const m = /^bytes=(\d+)-(\d*)$/.exec(e.request.headers.get('range') || '');
  const start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : Infinity;
  try {
    const r = await ask(client, { op: 'range', id, start, end });
    const last = start + r.buf.byteLength - 1;
    return new Response(r.buf, { status: 206, headers: {
      'Content-Type': r.type || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'Content-Range': `bytes ${start}-${last}/${r.size}`, 'Content-Length': String(r.buf.byteLength) } });
  } catch { return new Response('', { status: 416 }); }
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  const s = /\/stream\/([0-9a-f]{32})$/.exec(u.pathname);
  if (s) return e.respondWith(stream(e, s[1]));
  e.respondWith(caches.open(V).then(c => c.match(e.request, { ignoreSearch: true })).then(r => r || fetch(e.request)));
});
