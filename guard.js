'use strict';
/* Tentativi con password sbagliata: data e ora sempre, foto se attivata e se l'iPhone lo consente. */
let snapping = false;
const front = () => navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 1280 } } });
async function snap() {
  let cam, v;
  try {
    cam = await front();
    v = el('video', { muted: true, className: 'hid' }); v.setAttribute('playsinline', ''); v.setAttribute('muted', ''); v.srcObject = cam; document.body.append(v);
    const ready = v.readyState >= 2 ? null : once(v, 'loadeddata'); v.play().catch(() => { }); await soon(ready, 5000);
    await new Promise(r => setTimeout(r, 300));             // il primo fotogramma e' spesso buio
    const s = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight)), c = el('canvas', { width: Math.round(v.videoWidth * s), height: Math.round(v.videoHeight * s) });
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return await (await new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('vuota')), 'image/jpeg', 0.85))).arrayBuffer();
  } finally { stopCam(cam); v?.remove(); }
}
async function wrongPassword() {
  try {
    const time = Date.now(), r = await call('intrude', [null, time, null]);      // prima il registro: resta anche se chiude l'app
    if (!r?.photo || snapping) return;
    snapping = true;
    try { await call('intrude', [r.name, time, await snap()]); } finally { snapping = false; }
  } catch { /* permesso negato o fotocamera assente: resta il registro */ }
}
const newTries = () => S.tries.list.filter(t => t.time > S.tries.seen).length;
const when = new Intl.DateTimeFormat('it-IT', { dateStyle: 'full', timeStyle: 'medium' });
async function triesScreen() {
  S.tries = await call('tries'); const { list, photo } = S.tries, urls = [];
  const leave = async () => { urls.forEach(u => URL.revokeObjectURL(u)); await home(); };
  const cards = await Promise.all(list.slice(0, 100).map(async t => {
    let img = null;
    if (t.photo) { const u = URL.createObjectURL(new Blob([await call('tryPhoto', [t.name])], { type: 'image/jpeg' })); urls.push(u); img = el('img', { src: u, alt: 'Foto scattata al tentativo' }); }
    return el('div', { className: 'card try' }, p(t.time ? when.format(t.time) : 'Tentativo non leggibile'), img || p('Senza foto', 'mute'));
  }));
  show(btn('‹ Indietro', leave, 'small'), el('h1', {}, 'Password sbagliate'),
    el('div', { className: 'card' }, p(photo ? 'Foto attiva' : 'Foto non attiva', photo ? 'ok' : ''),
      p('Data e ora si salvano sempre. Con la foto attiva, a ogni errore scatta la fotocamera davanti. L’iPhone può chiedere il permesso a chi sta provando: se lo nega, resta solo l’orario. Vale anche quando sbagli tu.', 'mute'),
      btn(photo ? 'Disattiva la foto' : 'Attiva la foto', async () => {
        if (!photo) try { stopCam(await front()); } catch { throw new Error('L’iPhone non ha dato il permesso per la fotocamera'); }
        await call('triesPhoto', [!photo]); await triesScreen();
      }, photo ? '' : 'main')),
    list.length ? null : p('Nessun tentativo.', 'mute'), ...cards, list.length > 100 ? p('Sono mostrati gli ultimi 100 su ' + nf.format(list.length) + '.', 'mute') : null,
    list.length ? btn('Cancella il registro', async () => { if (await sheet('Cancellare tutti i tentativi?', [{ t: 'Cancella per sempre', v: 1, c: 'del' }])) { await call('triesDel', [list.map(t => t.name)]); await triesScreen(); } }, 'del') : null);
  if (list.length) await call('triesSeen', [Math.max(...list.map(t => t.time))]);
}
