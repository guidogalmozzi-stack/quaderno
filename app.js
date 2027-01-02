'use strict';
const $app = document.getElementById('app');
const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const VERSION = 13;
let busy = false, unlocked = false, hold = false, owed = false, away = false, locking = false;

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
const show = (...k) => { document.getElementById('note')?.remove(); document.body.classList.remove('app'); $app.replaceChildren(...k.filter(Boolean)); scrollTo(0, 0); };
const btn = (t, f, c = '') => el('button', { className: c, type: 'button', onclick: async e => { const b = e.currentTarget; b.disabled = true; try { await f(); } catch (x) { note(x.message); } finally { b.disabled = false; } } }, t);
const p = (t, c = '') => el('p', { className: c }, t);
function note(t) { document.getElementById('note')?.remove(); const n = el('button', { id: 'note', type: 'button', className: 'bad', onclick: () => n.remove() }, t); n.setAttribute('role', 'alert'); (document.querySelector('dialog[open]') || document.body).append(n); }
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
const sink = { begin: it => call('begin', [it]), put: (id, i, b) => call('put', [id, i, b], [b]), finish: (id, c) => call('finish', [id, c]), album: (n, k, f) => call('mergeAlbum', [n, k, f]) };
async function protection(request) {
  if (!navigator.storage?.persisted) return false;
  if (await navigator.storage.persisted()) return true;
  return request ? navigator.storage.persist() : false;
}
async function hashKey(s) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, '0')).join(''); }
async function fromFiles(list) {
  const out = []; let skipped = 0;
  for (const x of list) {
    const f = x.file || x; if (f.name === '.DS_Store') { skipped++; continue; }
    const name = x.path || f.webkitRelativePath || f.name;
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
    const v = (x.bytes - b0) / Math.max(1, now - t0) / 1000, r = v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
    l2.textContent = `File ${x.idx + 1} di ${x.n}` + (unlocked ? '' : `: ${x.name}`) +        // sull'iPhone niente nomi: potrebbero restare nell'anteprima
       (now - t0 > 3000 && v > 0 ? ` (${r ? nf.format(r) : 'meno di 0,1'} MB al secondo)` : '');
  } };
}

/* --- schermate --- */
async function start() {
  if (!navigator.storage?.getDirectory || !window.isSecureContext) return show(el('h1', {}, 'Quaderno'), p('Questo browser non può usare Quaderno. Serve Safari aggiornato.'));
  if (iOS && !standalone) return show(el('h1', {}, 'Quaderno'), el('div', { className: 'card' },
    p('Per usarlo, aggiungilo alla schermata Home:'), p('1. Tocca il pulsante Condividi di Safari.'), p('2. Scegli «Aggiungi alla schermata Home».'), p('3. Apri Quaderno dalla nuova icona.')),
    p('Aperto così, dentro Safari, i dati non sarebbero protetti.', 'mute'), p('Versione ' + VERSION, 'mute'));
  try { screen.orientation?.lock?.('portrait')?.catch(() => { }); } catch { /* non disponibile: vale il manifest */ }
  if (!iOS && !new URLSearchParams(location.search).has('archivio')) { startWorker(); navigator.locks?.request('pacchi', { ifAvailable: true }, l => l && call('packClean').catch(() => { }).then(() => new Promise(() => { }))); return macHome(); }
  const free = await new Promise(ok => navigator.locks ? navigator.locks.request('quaderno', { ifAvailable: true }, l => { ok(!!l); return l ? new Promise(() => { }) : null; }) : ok(true));
  if (!free) return show(el('h1', {}, 'Quaderno'), p('È già aperto in un’altra finestra. Chiudi quella e riapri.'));
  startWorker(); call('packClean').catch(() => { }); gate();
}
async function gate() {
  const s = await call('status');
  if (s.exists) return lockScreen(s);
  if (s.leftovers) return show(el('h1', {}, 'Quaderno'), p('Ci sono dati che non si possono più aprire. Occupano ' + gb((await call('usage')).disk) + '.'), btn('Distruggi e ricomincia', wipeScreen, 'del'));
  const a = secret('k1'), b = secret('k2');
  show(el('h1', {}, 'Crea il quaderno'), 
    el('div', { className: 'card' }, el('label', { htmlFor: 'k1' }, 'Password (almeno 12 caratteri)'), a, el('label', { htmlFor: 'k2' }, 'Ripeti la password'), b,
      p('Se la dimentichi, i dati sono persi. Non esiste un recupero. Dopo 5 password sbagliate di fila bisogna aspettare sempre di più, da 3 a 48 ore; alla decima si cancella tutto.', 'mute'),
      btn('Crea', async () => {
        if (a.value.length < 12) throw new Error('La password deve avere almeno 12 caratteri');
        if (a.value !== b.value) throw new Error('Le due password sono diverse');
        away = false; await call('create', [a.value]); unlocked = true; if (away) return lock(); await protection(true); await home();
      }, 'main')));
}
const spell = ms => {
  const m = Math.max(1, Math.ceil(ms / 60000)), h = Math.floor(m / 60), r = m % 60;
  return [h && (h === 1 ? '1 ora' : h + ' ore'), r && (r === 1 ? '1 minuto' : r + ' minuti')].filter(Boolean).join(' e ');
};
function lockScreen(s) {
  const a = secret('k0'), warn = p('', 'bad'), form = el('div', { className: 'card' }, el('label', { htmlFor: 'k0' }, 'Password'), a, warn);
  const big = el('div', { className: 'big' }), info = p('', 'bad'), net = p('', 'mute');
  const pause = el('div', { className: 'card', id: 'wait' }, el('h2', {}, 'Troppi errori'), p('Potrai riprovare tra:'), big, p('Fino ad allora non si apre nemmeno con la password giusta.', 'mute'), info, net);
  let timer = 0;
  const paint = x => {
    clearTimeout(timer); const w = x.wait > 0, n = x.left; form.hidden = w; pause.hidden = !w; warn.hidden = n >= 10;
    warn.textContent = n === 1 ? 'Ultimo tentativo: se sbagli ancora, si cancella tutto per sempre.'
      : `Tentativi rimasti: ${n} di 10. ` + (x.next ? `Se sbagli ancora, dovrai aspettare ${spell(x.next)}.` : 'Poi si cancella tutto per sempre.');
    info.textContent = n === 1 ? 'Resta un solo tentativo, poi si cancella tutto per sempre.' : `Tentativi rimasti: ${n} di 10.`;
    if (!w) return;
    big.textContent = spell(x.wait);
    net.textContent = x.net ? 'Il conto va avanti anche con Quaderno chiuso. Cambiare l’ora dell’iPhone non serve.' : 'Senza internet il conto va avanti solo con Quaderno aperto.';
    timer = setTimeout(() => check().catch(() => paint(x)), Math.min(30000, x.wait + 1000));
  };
  const check = async () => { if (pause.isConnected && !pause.hidden) paint(await call('waiting')); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check().catch(() => { }); });
  const go = async () => {
    const pw = a.value; if (!pw) throw new Error('Scrivi la password');
    a.value = ''; away = false; const r = await call('unlock', [pw]);
    if (r.wiped) return show(el('h1', {}, 'Tutto distrutto'), p('La password è stata sbagliata 10 volte di fila. Tutti i dati sono stati cancellati per sempre.'), btn('Ricomincia', () => location.reload()));
    if (r.wrong) { paint(r); wrongPassword(); throw new Error('Password sbagliata'); }
    if (r.wait > 0) return paint(r);
    unlocked = true; if (away) return lock();       // uscito mentre si apriva
    await protection(true); await home(); call('reindex').catch(() => { }); if (r.unreadable) note(`${files(r.unreadable)} non si può leggere. Non ho cancellato nulla.`); };
  const size = p('', 'mute'); call('weigh').then(d => { if (d !== null) size.textContent = 'Occupa ' + gb(d) + '.'; }).catch(() => { });
  form.append(btn('Apri', go, 'main')); paint(s);
  show(el('h1', {}, 'Quaderno chiuso'), form, pause, size);
  a.addEventListener('keydown', e => e.key === 'Enter' && go().catch(x => note(x.message)));
}
function wipeScreen() {
  const a = el('input', { type: 'text', id: 'w', autocapitalize: 'characters', autocomplete: 'off' });
  show(el('h1', {}, 'Distruggi tutto'), p('Cancella per sempre tutti i file e libera lo spazio.'),
    el('div', { className: 'card' }, el('label', { htmlFor: 'w' }, 'Per confermare scrivi DISTRUGGI'), a, btn('Distruggi per sempre', async () => {
      if (a.value.trim().toUpperCase() !== 'DISTRUGGI') throw new Error('Scrivi DISTRUGGI per confermare');
      const u = await call('wipe'); localStorage.removeItem('sciolti'); if (u.entries) throw new Error('Non tutto è stato cancellato: riprova');
      show(el('h1', {}, 'Tutto distrutto'), p('Dati rimasti nel quaderno: ' + exact(u.disk) + '.', 'ok'), btn('Ricomincia', () => location.reload()));
    }, 'del')), btn('Annulla', () => location.reload()));
}
async function addFiles(list) {
  if (!list.length) return;
  if (list.some(isPack)) { if (!list.every(isPack)) throw new Error('Scegli i pacchetti separatamente dagli altri file'); return importPacks(list); }
  const pc = progressCard('Cifro e controllo i file'); show(pc.node, p('Tieni aperta questa schermata.', 'mute'));
  try { resultScreen(await working(async () => ingest((await fromFiles(list)).items, pc.set)), 'copiati', home); }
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
async function sendScreen(items, back, extra, albums) {
  if (owed) return lock();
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
      const r = await working(() => Link.sendAll(w, items, pc.set, albums)); w.die('fine');
      resultScreen(r, 'inviati', back, extra);
    } catch (e) {
      stopCam(cam); L.pc.close(); if (shut) return;
      show(el('h1', {}, 'Interrotto'), p(hot ? HOTSPOT : e.message, 'bad'), hot ? null : p(WIFI, 'mute'), p('Non è stato cancellato nulla. Ricollegandoti riprende da dove era arrivato.'), btn('Ricollega e riprendi', () => sendScreen(items, back, extra, albums), 'main'), btn('Esci', back));
    }
  }
}
async function receiveScreen() {
  if (owed) return lock();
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
let macIdle = false;      // pagina di invio aperta ma ferma: si puo' aggiornare da sola
/* file e cartelle trascinati dal Finder, con le sottocartelle */
async function dropped(dt) {
  const out = [], walk = async en => {
    if (en.isFile) return out.push({ file: await new Promise((ok, no) => en.file(ok, no)), path: en.fullPath.replace(/^\//, '') });
    const r = en.createReader(); for (;;) { const l = await new Promise((ok, no) => r.readEntries(ok, no)); if (!l.length) break; for (const x of l) await walk(x); }
  };
  for (const en of [...dt.items].map(x => x.webkitGetAsEntry?.()).filter(Boolean)) await walk(en);
  return out;
}
/* ogni cartella scelta e' un gruppo, che sull'iPhone diventa un album; i file sciolti scelti insieme sono un gruppo */
let macTake = null;
for (const t of ['dragover', 'drop']) addEventListener(t, e => {
  if (iOS || unlocked) return; e.preventDefault();
  if (t === 'drop' && macTake && document.getElementById('folder')) { const take = macTake, l = dropped(e.dataTransfer); l.then(take).catch(x => note('Non riesco a leggere quello che hai trascinato: ' + x.message)); }
});
function macHome(groups = [], skipped = 0) {
  macIdle = !groups.length;
  const go = async list => {
    if (!list.length) return groups.length ? null : note('Nella cartella non ci sono file.');
    macTake = null; macIdle = false; const r = await fromFiles(list), by = new Map(); let twice = 0;
    for (const x of r.items) { const d = x.name.split('/').slice(0, -1).join('/'); by.has(d) ? by.get(d).push(x) : by.set(d, [x]); }
    const all = [...groups], last = d => d.split('/').pop(), ends = [...by.keys()].map(last);      // nome della sottocartella; il percorso intero solo se ce ne sono due uguali
    for (const [d, items] of [...by].sort((x, y) => x[0].localeCompare(y[0], 'it', { numeric: true }))) {
      const top = ends.filter(e => e === last(d)).length > 1 ? d.split('/').join(' › ') : last(d);
      const from = 'invio:' + await hashKey(items.map(x => x.key).sort().join()); if (all.some(g => g.from === from)) { twice++; continue; }
      all.push({ name: top || 'Invio del ' + new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(Date.now()), items, from });
    }
    macHome(all, skipped + r.skipped); if (twice) note('Era già nell’elenco: non l’ho aggiunta due volte.');
  };
  macTake = go; const input = (id, folder) => { const x = el('input', { type: 'file', multiple: true, id, onchange: e => go([...e.target.files]).catch(y => note(y.message)) }); if (folder) x.webkitdirectory = true; return x; };
  const a = input('files'), b = input('folder', true), title = el('h1', {}, groups.length ? 'Pronto da inviare' : 'Invia dal Mac all’iPhone');
  if (!groups.length) return show(title, p('I file vanno dal Mac all’iPhone cifrati e senza passare da internet, con AirDrop o sul tuo Wi-Fi. Sul Mac non viene cancellato nulla.'),
    a, b, btn('Scegli le cartelle', () => b.click(), 'main'), btn('Scegli dei file', () => a.click()), p('Per mandare più cartelle insieme puoi anche trascinarle qui dal Finder. Ogni cartella arriva sull’iPhone in un album suo, e anche ogni sottocartella.'), p('Versione ' + VERSION, 'mute'));
  const items = [...new Map(groups.flatMap(g => g.items).map(x => [x.key, x])).values()], albums = groups.map(g => ({ name: g.name, keys: g.items.map(x => x.key), from: g.from })), sum = l => l.reduce((n, x) => n + x.size, 0), tot = sum(items);
  show(title, a, b, el('div', { className: 'card' }, el('div', { className: 'big' }, gb(tot)), p(`${files(items.length)}, ${exact(tot)}`, 'mute'), skipped ? p(`Escluso ${files(skipped)} di sistema (.DS_Store).`, 'mute') : null, p(groups.length === 1 ? `Sull’iPhone: album «${groups[0].name}»` : `Sull’iPhone: ${groups.length} album separati`)),
    groups.length > 1 ? el('div', { className: 'card grp' }, ...groups.map(g => el('div', {}, el('span', {}, el('strong', {}, g.name), el('small', { className: 'mute' }, `${files(g.items.length)}, ${human(sum(g.items))}`)), btn('Togli', () => macHome(groups.filter(x => x !== g), skipped), 'small')))) : null,
    btn('Aggiungi un’altra cartella', () => b.click()), p('Oppure trascinala qui dal Finder.', 'mute'),
    btn('Prepara per AirDrop', () => sendPacks(items, () => macHome(), albums, async () => { const c = sessionStorage.getItem('codice') || Pack.newCode(); sessionStorage.setItem('codice', c); return c; }), 'main'), p('Non serve il Wi-Fi di casa. Crea dei pacchetti cifrati nella cartella Download: serve spazio libero sul Mac pari a circa due volte questi file.', 'mute'),
    el('details', {}, el('summary', {}, 'Altro modo: collegamento sullo stesso Wi-Fi'), p('Di solito è più lento. I due dispositivi devono stare accesi e sulla stessa rete.', 'mute'), btn('Collega l’iPhone', () => sendScreen(items, () => macHome(), 'L’iPhone ha riletto ogni file e corrisponde all’originale. Prima di cancellare dal Mac, apri qualche file sull’iPhone: dopo sarà l’unica copia.', albums))), btn('Ricomincia da capo', () => macHome()));
}

/* --- avvio --- */
addEventListener('beforeunload', e => { if (busy) e.preventDefault(); });
/* Blocco immediato quando si esce. Un'attivita' in corso finisce, poi si blocca (owed).
   hold: e' aperta una finestra dell'iPhone (scelta foto, condivisione), che non e' un'uscita. */
const cover = () => document.documentElement.classList.add('cover');
const uncover = () => { if (!locking) document.documentElement.classList.remove('cover'); };
/* iOS fotografa l'app per il selettore e non avvisa la pagina in tempo: quando arriva 'hidden' il disegno e' gia' fermo.
   L'unico segnale che puo' arrivare prima e' il dito: il gesto per uscire parte sempre dal bordo in basso.
   Si copre appena il dito tocca li'; se il sistema prende il gesto (touchcancel) resta coperto fino al tocco successivo. */
let edge = false, eat = 0;
addEventListener('click', e => { if (Date.now() - eat < 700) { eat = 0; e.stopPropagation(); e.preventDefault(); } }, true);   // il tocco che scopre non deve premere cio' che sta sotto
addEventListener('touchstart', e => {
  if (!unlocked || e.touches.length !== 1) return;
  eat = document.documentElement.classList.contains('cover') ? Date.now() : 0;
  edge = e.touches[0].clientY > innerHeight - 34; edge ? cover() : uncover();
}, { capture: true, passive: true });
addEventListener('touchend', () => { if (edge) { edge = false; uncover(); } }, { capture: true, passive: true });
addEventListener('touchcancel', () => { edge = false; }, { capture: true, passive: true });
async function lock() {
  if (locking) return; locking = true; unlocked = false;
  cover();
  for (const m of document.querySelectorAll('video,audio')) m.pause();
  await Promise.race([call('shut').catch(() => { }), new Promise(r => setTimeout(r, 1500))]);
  location.reload();
}
let hid = 0; document.addEventListener('visibilitychange', () => {
  if (document.hidden) away = true;
  if (!unlocked) return;
  document.hidden ? cover() : uncover();
  if (document.hidden) { hid = Date.now(); if (busy) owed = true; else if (!hold) lock(); }
  else if (hold && !busy && hid && Date.now() - hid > 120000) lock();
});
addEventListener('pointerdown', () => { hold = false; }, true);      // si tocca di nuovo l'app: quella finestra e' chiusa
if ('serviceWorker' in navigator) {
  /* una versione nuova parte solo quando lo decide chi usa l'app, o alla prossima apertura */
  let applying = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => applying && location.reload());
  const offer = w => {
    if (!w || !navigator.serviceWorker.controller || document.getElementById('upd')) return;
    if (macIdle) { applying = true; return w.postMessage('attiva'); }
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
      port.postMessage({ buf: out.buffer, size: f.size, type: typeOf(f) }, [out.buffer]);
    } catch (x) { port.postMessage({ err: x.message }); }
  });
}
start().catch(e => note(e.message));
