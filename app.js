'use strict';
const $app = document.getElementById('app');
const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const VERSION = 3;
let busy = false, unlocked = false;

/* --- utilita' --- */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k.startsWith('on') ? e.addEventListener(k.slice(2), v) : k in e && k !== 'list' ? e[k] = v : e.setAttribute(k, v);
  e.append(...kids.filter(k => k != null)); return e;
}
/* Campo coperto che iPhone non tratta come password da salvare. Se il browser non sa coprirlo, resta un campo password. */
const secret = id => {
  const cover = CSS.supports('-webkit-text-security', 'disc'), e = el('input', { type: cover ? 'text' : 'password', id, className: 'sec', autocomplete: 'off', spellcheck: false });
  for (const [k, v] of [['autocorrect', 'off'], ['autocapitalize', 'none'], ['writingsuggestions', 'false'], ['data-1p-ignore', ''], ['data-lpignore', 'true']]) e.setAttribute(k, v);
  return e;
};
const show = (...k) => { $app.replaceChildren(...k.filter(Boolean)); scrollTo(0, 0); };
const btn = (t, f, c = '') => el('button', { className: c, type: 'button', onclick: async e => { const b = e.currentTarget; b.disabled = true; try { await f(); } catch (x) { note(x.message); } finally { b.disabled = false; } } }, t);
const p = (t, c = '') => el('p', { className: c }, t);
function note(t) { document.getElementById('note')?.remove(); const n = el('p', { id: 'note', className: 'bad card' }, t); n.setAttribute('role', 'alert'); $app.prepend(n); scrollTo(0, 0); }
const nf = new Intl.NumberFormat('it-IT'), gf = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const gb = b => gf.format(b / 1e9) + ' GB', exact = b => nf.format(b) + ' byte';
const human = b => b >= 1e9 ? gb(b) : b >= 1e6 ? nf.format(Math.round(b / 1e5) / 10) + ' MB' : nf.format(Math.ceil(b / 1e3)) + ' KB';
const files = n => n === 1 ? '1 file' : nf.format(n) + ' file';

/* --- archivio --- */
let W, seq = 0; const wait = new Map();
function startWorker() {
  W = new Worker('worker.js');
  W.onmessage = ({ data: d }) => { const x = wait.get(d.id); wait.delete(d.id); d.err ? x.no(new Error(d.err)) : x.ok(d.r); };
  W.onerror = e => { for (const x of wait.values()) x.no(new Error('Errore interno: ' + e.message)); wait.clear(); };
}
const call = (op, args = [], tr = []) => new Promise((ok, no) => { const id = ++seq; wait.set(id, { ok, no }); W.postMessage({ id, op, args }, tr); });
const sink = { begin: it => call('begin', [it]), put: (id, i, b) => call('put', [id, i, b], [b]), finish: (id, c) => call('finish', [id, c]) };
async function protection(request) {
  if (!navigator.storage?.persisted) return false;
  if (await navigator.storage.persisted()) return true;
  return request ? navigator.storage.persist() : false;
}
async function hashKey(s) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, '0')).join(''); }
async function fromFiles(list) {
  const out = []; let skipped = 0;
  for (const f of list) {
    if (f.name === '.DS_Store') { skipped++; continue; }
    const name = f.webkitRelativePath || f.name;
    out.push({ key: await hashKey(`${name}|${f.size}|${f.lastModified}`), name, size: f.size, type: f.type, mtime: f.lastModified, read: i => f.slice(i * Link.CH, (i + 1) * Link.CH).arrayBuffer() });
  }
  return { items: out, skipped };
}
/* copia file scelti sul dispositivo con lo stesso controllo finale del trasferimento */
async function ingest(items, prog) {
  const total = items.reduce((a, x) => a + x.size, 0), failed = []; let base = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]; let key = it.key, r = 'bad';
    for (let t = 0; t < 3 && r !== 'ok'; t++) {
      const b = await sink.begin({ key, name: it.name, size: it.size, type: it.type, mtime: it.mtime });
      let c = new Uint8Array(32);
      try {
        for (let i = 0; i < Math.ceil(it.size / Link.CH); i++) {
          let buf; try { buf = await it.read(i); } catch (e) { throw Object.assign(e, { source: true }); }
          const j = new Uint8Array(64); j.set(c); j.set(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), 32);
          c = new Uint8Array(await crypto.subtle.digest('SHA-256', j));
          if (i >= b.have) await sink.put(b.id, i, buf);
          prog({ idx, n: items.length, name: it.name, bytes: base + Math.min(it.size, (i + 1) * Link.CH), total });
        }
      } catch (e) { if (!e.source) throw e; r = 'illeggibile'; break; }
      r = await sink.finish(b.id, [...c].map(x => x.toString(16).padStart(2, '0')).join(''));
      if (r === 'conflict') key += '#';
    }
    if (r !== 'ok') failed.push({ name: it.name, why: r === 'illeggibile' ? 'non leggibile' : 'il controllo finale non torna' });
    base += it.size;
  }
  return { n: items.length, sent: items.length - failed.length, total, failed };
}

/* --- attivita' lunghe: schermo acceso --- */
async function working(fn) {
  busy = true; let lock = null;
  const get = async () => { try { lock = await navigator.wakeLock.request('screen'); } catch { } };
  const vis = () => document.visibilityState === 'visible' && get();
  await get(); document.addEventListener('visibilitychange', vis);
  try { return await fn(); } finally { busy = false; document.removeEventListener('visibilitychange', vis); lock?.release().catch(() => { }); }
}
function progressCard(title) {
  const bar = el('progress', { max: 1, value: 0 }), l1 = p('In attesa…'), l2 = p('', 'mute'); let t0 = 0, b0 = 0;
  return { node: el('div', { className: 'card' }, el('h2', {}, title), bar, l1, l2), set(x) {
    const now = performance.now(); if (!t0) { t0 = now; b0 = x.bytes; }
    bar.value = x.total ? x.bytes / x.total : 1;
    l1.textContent = `${gb(x.bytes)} di ${gb(x.total)}`;
    const v = (x.bytes - b0) / Math.max(1, now - t0) / 1000;
    l2.textContent = `File ${x.idx + 1} di ${x.n}: ${x.name}` + (now - t0 > 3000 && v > 0 ? ` (${nf.format(Math.round(v))} MB al secondo)` : '');
  } };
}

/* --- schermate --- */
async function start() {
  if (!navigator.storage?.getDirectory || !window.isSecureContext) return show(el('h1', {}, 'Quaderno'), p('Questo browser non può usare Quaderno. Serve Safari aggiornato.'));
  if (iOS && !standalone) return show(el('h1', {}, 'Quaderno'), el('div', { className: 'card' },
    p('Per usarlo, aggiungilo alla schermata Home:'), p('1. Tocca il pulsante Condividi di Safari.'), p('2. Scegli «Aggiungi alla schermata Home».'), p('3. Apri Quaderno dalla nuova icona.')),
    p('Aperto così, dentro Safari, i dati non sarebbero protetti.', 'mute'));
  if (!iOS && !new URLSearchParams(location.search).has('archivio')) return macHome();
  const free = await new Promise(ok => navigator.locks ? navigator.locks.request('quaderno', { ifAvailable: true }, l => { ok(!!l); return l ? new Promise(() => { }) : null; }) : ok(true));
  if (!free) return show(el('h1', {}, 'Quaderno'), p('È già aperto in un’altra finestra. Chiudi quella e riapri.'));
  startWorker(); gate();
}
async function gate() {
  const s = await call('status');
  if (s.exists) return lockScreen(s);
  if (s.leftovers) return show(el('h1', {}, 'Quaderno'), p('Ci sono dati che non si possono più aprire. Occupano ' + gb(s.disk) + '.'), btn('Distruggi e ricomincia', wipeScreen, 'del'));
  const a = secret('k1'), b = secret('k2');
  show(el('h1', {}, 'Crea il quaderno'), 
    el('div', { className: 'card' }, el('label', { htmlFor: 'k1' }, 'Password (almeno 12 caratteri)'), a, el('label', { htmlFor: 'k2' }, 'Ripeti la password'), b,
      p('Se la dimentichi, i dati sono persi. Non esiste un recupero.', 'mute'),
      btn('Crea', async () => {
        if (a.value.length < 12) throw new Error('La password deve avere almeno 12 caratteri');
        if (a.value !== b.value) throw new Error('Le due password sono diverse');
        await call('create', [a.value]); unlocked = true; await protection(true); await home();
      }, 'main')));
}
function lockScreen(s) {
  const a = secret('k0');
  const go = async () => { const pw = a.value; a.value = ''; const r = await call('unlock', [pw]); unlocked = true; await protection(true); await home(); if (r.unreadable) note(`${files(r.unreadable)} non si può leggere. Non ho cancellato nulla.`); };
  show(el('h1', {}, 'Quaderno chiuso'), el('div', { className: 'card' }, el('label', { htmlFor: 'k0' }, 'Password'), a, btn('Apri', go, 'main')),
    p('Occupa ' + gb(s.disk) + '.', 'mute'), btn('Distruggi tutto', wipeScreen, 'del'));
  a.addEventListener('keydown', e => e.key === 'Enter' && go().catch(x => note(x.message)));
}
function wipeScreen() {
  const a = el('input', { type: 'text', id: 'w', autocapitalize: 'characters', autocomplete: 'off' });
  show(el('h1', {}, 'Distruggi tutto'), p('Cancella per sempre tutti i file e libera lo spazio. Non serve la password e nessun file viene mostrato.'),
    el('div', { className: 'card' }, el('label', { htmlFor: 'w' }, 'Per confermare scrivi DISTRUGGI'), a, btn('Distruggi per sempre', async () => {
      if (a.value.trim().toUpperCase() !== 'DISTRUGGI') throw new Error('Scrivi DISTRUGGI per confermare');
      const u = await call('wipe'); if (u.entries) throw new Error('Non tutto è stato cancellato: riprova');
      show(el('h1', {}, 'Tutto distrutto'), p('Dati rimasti nel quaderno: ' + exact(u.disk) + '.', 'ok'), btn('Ricomincia', () => location.reload()));
    }, 'del')), btn('Annulla', () => location.reload()));
}
async function home() {
  const [u, list, prot] = [await call('usage'), await call('list'), await protection(false)];
  const pick = el('input', { type: 'file', multiple: true, id: 'pick', onchange: e => addFiles([...e.target.files]) });
  const done = list.filter(f => f.done).sort((a, b) => a.name.localeCompare(b.name, 'it'));
  show(el('h1', {}, 'Quaderno'),
    el('div', { className: 'card' }, el('div', { className: 'big', id: 'gb' }, gb(u.disk)), p(exact(u.disk) + ' occupati sul telefono', 'mute'),
      p(`${files(u.done)}, contenuto originale ${exact(u.content)}`, 'mute'), u.partial ? p(`${files(u.partial)} a metà: ripeti il caricamento per completare`, 'bad') : null,
      u.quota ? p('Spazio che Safari dichiara: circa ' + gb(u.quota) + '. È una cifra indicativa e cresce quando aggiungi file.', 'mute') : null),
    el('div', { className: 'card' }, prot ? p('Protetti dalla pulizia automatica', 'ok') : p('NON protetti dalla pulizia automatica', 'bad'),
      p(prot ? 'L’iPhone ha confermato la protezione adesso.' : 'L’iPhone potrebbe cancellare i dati se manca spazio. Non caricare file importanti.', 'mute'),
      prot ? null : btn('Chiedi la protezione', async () => { await protection(true); await home(); })),
    pick, btn('Aggiungi file da questo dispositivo', () => pick.click(), 'main'), btn('Ricevi da Mac o da un altro iPhone', receiveScreen),
    done.length ? btn('Invia tutto a un altro iPhone', () => sendScreen(done.map(f => ({ ...f, read: i => call('readChunk', [f.id, i]) })), home)) : null,
    el('h2', {}, 'File'), done.length ? el('ul', { className: 'card' }, ...done.map(f => el('li', {}, btn(`${f.name} (${human(f.size)})`, () => fileScreen(f))))) : p('Vuota.', 'mute'),
    el('h2', {}, 'Altro'), btn('Cambia password', pwScreen), btn('Chiudi il quaderno', () => location.reload()), btn('Distruggi tutto', wipeScreen, 'del'), p('Versione ' + VERSION, 'mute'));
}
async function addFiles(list) {
  if (!list.length) return;
  const pc = progressCard('Cifro e controllo i file'); show(pc.node, p('Tieni aperta questa schermata.', 'mute'));
  try { const { items } = await fromFiles(list); resultScreen(await working(() => ingest(items, pc.set)), 'copiati', home); }
  catch (e) { await home(); note(e.message + '. Per continuare, scegli di nuovo gli stessi file.'); }
}
function resultScreen(r, verb, back, extra) {
  const all = r.sent === r.n && !r.failed?.length;
  show(el('h1', {}, all ? 'Completo' : 'NON completo'),
    el('div', { className: 'card' }, p(`${nf.format(r.sent)} di ${files(r.n)} ${verb} e ricontrollati uno per uno.`, all ? 'ok' : 'bad'), p('Totale: ' + exact(r.total), 'mute'), ...(r.failed || []).map(f => p(`${f.name}: ${f.why}`, 'bad'))),
    all && extra ? p(extra) : null, btn('Continua', back, 'main'));
}
function pwScreen() {
  const f = ['Password attuale', 'Nuova password (almeno 12 caratteri)', 'Ripeti la nuova password'].map((t, i) => [t, secret('c' + i)]);
  show(el('h1', {}, 'Cambia password'), el('div', { className: 'card' }, ...f.flatMap(([t, i]) => [el('label', { htmlFor: i.id }, t), i]), btn('Cambia', async () => {
    const [o, n, r] = f.map(x => x[1].value);
    if (n.length < 12) throw new Error('La password deve avere almeno 12 caratteri'); if (n !== r) throw new Error('Le due password nuove sono diverse');
    await call('changePw', [o, n]); show(el('h1', {}, 'Password cambiata'), btn('Continua', home, 'main'));
  }, 'main')), btn('Annulla', home));
}
function fileScreen(f) {
  const box = el('div'); let url = null; const back = () => { if (url) URL.revokeObjectURL(url); return home(); };
  const n = Math.ceil(f.size / Link.CH), type = f.type || 'application/octet-stream';
  const whole = async cb => { const parts = []; for (let i = 0; i < n; i++) { parts.push(new Blob([await call('readChunk', [f.id, i])])); cb?.(i + 1); } return new File(parts, f.name.split('/').pop(), { type, lastModified: f.mtime }); };
  show(el('h1', {}, f.name.split('/').pop()), p(exact(f.size), 'mute'), box,
    /^image\//.test(type) ? btn('Guarda', async () => { url = URL.createObjectURL(await whole()); box.replaceChildren(el('img', { className: 'full', src: url, alt: f.name })); }) : null,
    /^(video|audio)\//.test(type) ? btn('Riproduci', () => { const v = el('video', { controls: true, src: 'stream/' + f.id }); v.setAttribute('playsinline', ''); v.onerror = () => note('Il video non parte: ' + (v.error?.message || 'errore')); box.replaceChildren(v); v.play().catch(() => { }); }) : null,
    btn('Salva fuori dal quaderno', async () => {
      const st = p('', 'mute'); box.replaceChildren(st);
      const file = await working(() => whole(i => st.textContent = `Preparo ${i} di ${n}…`));
      box.replaceChildren(p('La copia salvata fuori non è cifrata.', 'bad'), btn('Salva adesso', async () => {
        if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); } catch (e) { if (e.name !== 'AbortError') throw e; } }
        else { const u = URL.createObjectURL(file); el('a', { href: u, download: file.name }).click(); setTimeout(() => URL.revokeObjectURL(u), 60000); }
      }, 'main'));
    }),
    btn('Elimina questo file', () => { box.replaceChildren(p('Lo elimino per sempre?', 'bad'), btn('Sì, elimina', async () => { await call('del', [f.id]); await back(); }, 'del')); }, 'del'), btn('Indietro', back));
}

/* --- collegamento --- */
function qr(code) {
  const q = qrcode(0, 'L'); q.addData(code); q.make(); const n = q.getModuleCount(), c = el('canvas', { width: n * 6, height: n * 6 }), x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) x.fillRect(k * 6, r * 6, 6, 6);
  const t = el('textarea', { readOnly: true, value: code, className: 'code' }); t.setAttribute('aria-label', 'Codice da copiare');
  return el('div', {}, el('div', { className: 'qr' }, c), el('details', {}, el('summary', {}, 'Non riesci a inquadrarlo?'), p('Copia questo testo sull’altro dispositivo:', 'mute'), t, btn('Copia', () => navigator.clipboard.writeText(code))));
}
async function camera() { try { return await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } } }); } catch { return null; } }
function scan(cam, title, onCode) {
  const v = el('video', { muted: true, autoplay: true }); v.setAttribute('playsinline', '');
  const t = el('textarea', { className: 'paste' }); t.setAttribute('aria-label', 'Incolla il codice'); let off = false, last = '';
  const use = async c => { if (off || c === last) return; last = c; try { await onCode(c); off = true; } catch (e) { note(e.message); } };
  if (cam) { v.srcObject = cam; v.play().catch(() => { }); const c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
    const tick = () => { if (off || !v.isConnected && v.dataset.on) return; if (v.videoWidth) { v.dataset.on = 1; const s = Math.min(1, 800 / v.videoWidth); c.width = v.videoWidth * s; c.height = v.videoHeight * s; x.drawImage(v, 0, 0, c.width, c.height); const r = jsQR(x.getImageData(0, 0, c.width, c.height).data, c.width, c.height); if (r?.data) use(r.data); } setTimeout(tick, 150); }; tick(); }
  return el('div', { className: 'card' }, el('h2', {}, title), cam ? v : p('Fotocamera non disponibile: incolla il codice.', 'mute'), el('details', { open: !cam }, el('summary', {}, 'Incolla il codice'), t, btn('Usa questo codice', () => { last = ''; return use(t.value); })));
}
const stopCam = c => c?.getTracks().forEach(t => t.stop());
/* Un iPhone che fa da hotspot non mostra a Safari l'indirizzo di quella rete (172.20.10.x): il collegamento non regge. */
const HOTSPOT = 'Il Mac è collegato all’hotspot dell’iPhone. Così il collegamento diretto cade: collega tutti e due allo stesso Wi-Fi, per esempio quello di casa, e riprova.';
const WIFI = 'Controlla che siano sullo stesso Wi-Fi e che nessuno dei due usi l’hotspot dell’altro.';
const viaHotspot = code => /(^|[ ,])172\.20\.10\./.test(code || '');
async function sendScreen(items, back, extra) {
  const cam = await camera(), L = await Link.offer(); let shut = false, hot = viaHotspot(L.code);
  const quit = () => { shut = true; stopCam(cam); L.pc.close(); return back(); };
  show(el('h1', {}, 'Invia ' + files(items.length)), viaHotspot(L.code) ? p(HOTSPOT, 'bad') : p('Sull’altro dispositivo apri Quaderno e scegli «Ricevi». Devono essere sullo stesso Wi-Fi, non sull’hotspot di uno dei due.'),
    el('div', { className: 'card' }, el('h2', {}, '1. Fai inquadrare questo codice'), qr(L.code)),
    scan(cam, '2. Inquadra il codice dell’altro dispositivo', async c => { await L.accept(c); hot ||= viaHotspot(c); run(); }), btn('Annulla', quit));
  async function run() {
    const pc = progressCard('Invio cifrato in corso'); show(el('h1', {}, 'Mi collego…'), p('Può servire qualche secondo.', 'mute'), btn('Annulla', quit));
    let w;
    try {
      const dc = await L.dc; w = Link.wire(L.pc, dc); await Link.opened(L.pc, dc); stopCam(cam);
      show(pc.node, p('Tieni aperti e accesi entrambi i dispositivi.', 'mute'), btn('Interrompi', () => L.pc.close()));
      const r = await working(() => Link.sendAll(w, items, pc.set)); w.die('fine');
      resultScreen(r, 'inviati', back, extra);
    } catch (e) {
      stopCam(cam); L.pc.close(); if (shut) return;
      show(el('h1', {}, 'Interrotto'), p(hot ? HOTSPOT : e.message, 'bad'), hot ? null : p(WIFI, 'mute'), p('Non è stato cancellato nulla. Ricollegandoti riprende da dove era arrivato.'), btn('Ricollega e riprendi', () => sendScreen(items, back, extra), 'main'), btn('Esci', back));
    }
  }
}
async function receiveScreen() {
  const cam = await camera(); let L = null, hot = false;
  const quit = () => { stopCam(cam); L?.pc.close(); return home(); };
  show(el('h1', {}, 'Ricevi'), p('Sul Mac o sull’altro iPhone scegli «Invia», poi inquadra il codice che compare.'), scan(cam, '1. Inquadra il codice', async c => { L = await Link.answer(c); hot = viaHotspot(c) || viaHotspot(L.code); run(); }), btn('Annulla', quit));
  async function run() {
    show(el('h1', {}, 'Ricevi'), el('div', { className: 'card' }, el('h2', {}, '2. Fai inquadrare questo codice'), qr(L.code)), btn('Annulla', quit));
    let w;
    try {
      const dc = await Promise.race([L.dc, new Promise((_, no) => setTimeout(() => no(new Error('Tempo scaduto: ricomincia')), 180000))]);
      w = Link.wire(L.pc, dc); await Link.opened(L.pc, dc); stopCam(cam);
      const pc = progressCard('Ricevo, cifro e controllo'); show(pc.node, p('Tieni aperti e accesi entrambi i dispositivi.', 'mute'), btn('Interrompi', () => L.pc.close()));
      const r = await working(() => Link.receiveAll(w, sink, pc.set)); resultScreen(r, 'ricevuti', home);
    } catch (e) {
      stopCam(cam); L.pc.close();
      show(el('h1', {}, 'Interrotto'), p(hot ? HOTSPOT : e.message, 'bad'), hot ? null : p(WIFI, 'mute'), p('Quello che è arrivato resta qui. Ricollegandoti riprende da dove era arrivato.'), btn('Ricollega e riprendi', receiveScreen, 'main'), btn('Esci', home));
    }
  }
}
function macHome() {
  const go = async list => { const { items, skipped } = await fromFiles(list); if (!items.length) return;
    const tot = items.reduce((a, x) => a + x.size, 0);
    show(el('h1', {}, 'Pronto da inviare'), el('div', { className: 'card' }, el('div', { className: 'big' }, gb(tot)), p(`${files(items.length)}, ${exact(tot)}`, 'mute'), skipped ? p(`Escluso ${files(skipped)} di sistema (.DS_Store).`, 'mute') : null),
      btn('Collega l’iPhone', () => sendScreen(items, macHome, 'L’iPhone ha riletto ogni file e corrisponde all’originale. Prima di cancellare dal Mac, apri qualche file sull’iPhone: dopo sarà l’unica copia.'), 'main'), btn('Indietro', macHome)); };
  const a = el('input', { type: 'file', multiple: true, id: 'files', onchange: e => go([...e.target.files]) }), b = el('input', { type: 'file', id: 'folder', onchange: e => go([...e.target.files]) }); b.webkitdirectory = true;
  show(el('h1', {}, 'Invia dal Mac all’iPhone'), p('I file vanno dal Mac all’iPhone sul tuo Wi-Fi, cifrati e senza passare da internet. Sul Mac non viene cancellato nulla.'),
    a, b, btn('Scegli una cartella', () => b.click(), 'main'), btn('Scegli dei file', () => a.click()));
}

/* --- avvio --- */
addEventListener('beforeunload', e => { if (busy) e.preventDefault(); });
let hid = 0; document.addEventListener('visibilitychange', () => {
  if (document.hidden) hid = Date.now(); else if (unlocked && !busy && hid && Date.now() - hid > 120000) location.reload();
});
if ('serviceWorker' in navigator) {
  /* una versione nuova parte solo quando lo decide chi usa l'app, o alla prossima apertura */
  let applying = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => applying && location.reload());
  const offer = w => {
    if (!w || !navigator.serviceWorker.controller || document.getElementById('upd')) return;
    document.body.append(el('div', { id: 'upd' }, btn('Aggiornamento pronto: applica', () => { if (busy) throw new Error('Aspetta la fine del trasferimento'); applying = true; w.postMessage('attiva'); }, 'main')));
  };
  navigator.serviceWorker.register('sw.js').then(reg => {
    offer(reg.waiting);
    reg.addEventListener('updatefound', () => { const w = reg.installing; w?.addEventListener('statechange', () => w.state === 'installed' && offer(w)); });
  }).catch(() => { });
  navigator.serviceWorker.addEventListener('message', async e => {
    const { op, id, start, end } = e.data, port = e.ports[0]; if (op !== 'range') return;
    try {
      if (!unlocked) throw new Error('chiusa');
      const f = (await call('list')).find(x => x.id === id && x.done); if (!f || start >= f.size) throw new Error('fuori');
      const stop = Math.min(end, f.size - 1, start + 2097151), out = new Uint8Array(stop - start + 1);
      for (let i = Math.floor(start / Link.CH); i * Link.CH <= stop; i++) {
        const b = new Uint8Array(await call('readChunk', [id, i])), o = i * Link.CH, s = Math.max(0, start - o), z = Math.min(b.length, stop - o + 1);
        out.set(b.subarray(s, z), o + s - start);
      }
      port.postMessage({ buf: out.buffer, size: f.size, type: f.type }, [out.buffer]);
    } catch (x) { port.postMessage({ err: x.message }); }
  });
}
start().catch(e => note(e.message));
