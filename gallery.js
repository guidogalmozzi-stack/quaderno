'use strict';
/* Libreria, album e visione a schermo intero. Usa le funzioni di app.js. */
const EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', pdf: 'application/pdf' };
const base = f => f.name.split('/').pop();
const ext = f => (/\.([^.]{1,5})$/.exec(f.name) || [, ''])[1].toLowerCase();
const typeOf = f => f.type || EXT[ext(f)] || 'application/octet-stream';
const kind = f => { const t = typeOf(f).split('/')[0]; return t === 'image' || t === 'video' || t === 'audio' ? t : 'doc'; };
const S = { tab: 'lib', filter: 'all', album: null, list: [], albums: [], sel: null, adding: null, mix: null };
const byId = id => S.list.find(f => f.id === id);
const time = s => { s = Math.round(s); const m = Math.floor(s / 60), h = Math.floor(m / 60); return (h ? h + ':' + String(m % 60).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

/* --- finestre --- */
function sheet(title, options, extra) {
  return new Promise(ok => {
    const d = el('dialog', { className: 'sheet' }), end = v => { d.close(); d.remove(); ok(v); };
    d.append(el('h2', {}, title), ...(extra ? [extra] : []), ...options.map(o => el('button', { type: 'button', className: o.c || '', onclick: () => end(o.v) }, o.t)), el('button', { type: 'button', onclick: () => end(null) }, 'Annulla'));
    d.addEventListener('cancel', e => { e.preventDefault(); end(null); });
    d.addEventListener('click', e => e.target === d && end(null));
    document.body.append(d); d.showModal();
  });
}
async function askName(title, value = '') {
  const i = el('input', { type: 'text', id: 'name', value, maxLength: 100, autocomplete: 'off' }); i.setAttribute('aria-label', 'Nome dell’album');
  const r = await sheet(title, [{ t: 'Salva', v: 1, c: 'main' }], i), n = i.value.trim();
  if (!r) return null; if (!n) { note('Scrivi un nome per l’album'); return null; }
  return n;
}
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map(x => x.toString(16).padStart(2, '0')).join('');
async function saveAlbums(list) { S.albums = await call('setAlbums', [list]); }

/* --- anteprime: create sul telefono, conservate cifrate --- */
const TH = 384, failed = new Set(); let making = false, viewing = false;
function draw(src, w, h) {
  const c = el('canvas', { width: TH, height: TH }), x = c.getContext('2d'), s = Math.min(w, h);
  if (!s) throw new Error('vuota');
  x.fillStyle = '#fff'; x.fillRect(0, 0, TH, TH); x.drawImage(src, (w - s) / 2, (h - s) / 2, s, s, 0, 0, TH, TH); return c;
}
async function wholeBlob(f, cb) { const n = Math.ceil(f.size / Link.CH), parts = []; for (let i = 0; i < n; i++) { parts.push(new Blob([await call('readChunk', [f.id, i])])); cb?.(i + 1, n); } return new Blob(parts, { type: typeOf(f) }); }
const soon = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('tempo')), ms))]);
const once = (t, ev) => new Promise((ok, no) => { t.addEventListener(ev, ok, { once: true }); t.addEventListener('error', () => no(new Error('formato')), { once: true }); });
async function imageThumb(f) {
  const u = URL.createObjectURL(await wholeBlob(f)), i = new Image();
  try { const l = once(i, 'load'); i.src = u; await soon(l, 20000); return { c: draw(i, i.naturalWidth, i.naturalHeight) }; } finally { URL.revokeObjectURL(u); }
}
async function videoThumb(f) {
  const v = el('video', { muted: true, preload: 'auto', className: 'hid' }); v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
  document.body.append(v);
  try {
    const m = once(v, 'loadeddata'); v.src = 'stream/' + f.id; v.load(); v.play().then(() => v.pause()).catch(() => { });
    await soon(m, 20000); let c;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    for (const t of [Math.min(1, d / 3), d * 0.3]) {
      const s = once(v, 'seeked'); v.currentTime = t; await soon(s, 10000); await new Promise(r => setTimeout(r, 60));
      c = draw(v, v.videoWidth, v.videoHeight);
      const px = c.getContext('2d').getImageData(0, 0, TH, TH).data; let sum = 0; for (let i = 0; i < px.length; i += 1604) sum += px[i] + px[i + 1] + px[i + 2];
      if (sum / (px.length / 1604) > 24) break;               // non tenere un fotogramma nero
    }
    return { c, d };
  } finally { v.removeAttribute('src'); v.load(); v.remove(); }
}
async function makeThumb(f) {
  const { c, d } = await (kind(f) === 'image' ? imageThumb(f) : videoThumb(f));
  const jpg = new Uint8Array(await (await new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('vuota')), 'image/jpeg', 0.8))).arrayBuffer());
  const out = new Uint8Array(4 + jpg.length); new DataView(out.buffer).setFloat32(0, d || 0); out.set(jpg, 4);
  await call('setThumb', [f.id, out.buffer]); f.th = true;
}
const lacks = f => !f.th && !failed.has(f.id) && (kind(f) === 'image' || kind(f) === 'video');
async function thumbLoop() {
  if (making) return; making = true;
  try {
    for (;;) {
      if (!unlocked) return;
      if (busy || viewing || document.hidden) { await new Promise(r => setTimeout(r, 400)); continue; }
      const seen = [...document.querySelectorAll('.tile[data-near]')].map(t => byId(t.dataset.id)).find(f => f && lacks(f));
      const f = seen || S.list.find(lacks); if (!f) break;
      const st = document.getElementById('prep'); if (st) st.textContent = 'Preparo le anteprime: ne mancano ' + nf.format(S.list.filter(lacks).length);
      try { await makeThumb(f); for (const t of document.querySelectorAll(`.tile[data-id="${f.id}"][data-near]`)) fill(t); }
      catch (e) { if (/Spazio/.test(e.message)) { note('Spazio esaurito: non posso creare altre anteprime.'); return; } failed.add(f.id); }
    }
  } finally { making = false; const st = document.getElementById('prep'); if (st) st.textContent = ''; }
}
async function thumbURL(id) {
  const b = await call('thumb', [id]); if (!b) return null;
  return { d: new DataView(b).getFloat32(0), u: URL.createObjectURL(new Blob([new Uint8Array(b, 4)], { type: 'image/jpeg' })) };
}
async function fill(t) {
  const f = byId(t.dataset.id); if (!f?.th || t.querySelector('img') || t.dataset.busy) return;
  t.dataset.busy = 1;
  try {
    const r = await thumbURL(f.id); if (!r) { f.th = false; thumbLoop(); return; }
    if (!t.dataset.near || !t.isConnected) return URL.revokeObjectURL(r.u);
    t.querySelector('.ph')?.remove(); t.prepend(el('img', { src: r.u, alt: '', draggable: false }));
    if (r.d && !t.querySelector('.dur')) t.append(el('span', { className: 'dur' }, time(r.d)));
  } catch { } finally { delete t.dataset.busy; }
}
const near = new IntersectionObserver(es => { for (const { target: t, isIntersecting: on } of es) {
  if (on) { t.dataset.near = 1; fill(t); } else { delete t.dataset.near; const i = t.querySelector('img'); if (i) { URL.revokeObjectURL(i.src); i.replaceWith(ph(byId(t.dataset.id))); } }
} }, { rootMargin: '800px 0px' });
const ph = f => el('span', { className: 'ph' }, !f ? '' : { image: 'Foto', video: 'Video', audio: 'Audio' }[kind(f)] || ext(f).toUpperCase() || 'File');

/* --- griglia con selezione a trascinamento --- */
function tile(f, i) {
  const k = kind(f), t = el('button', { type: 'button', className: 'tile' }, ph(f), k === 'image' || k === 'video' ? null : el('span', { className: 'nm' }, base(f)), el('span', { className: 'ck' }));
  t.dataset.id = f.id; t.dataset.i = i; t.setAttribute('aria-label', base(f)); near.observe(t); return t;
}
const month = new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric' });
function grid(list, headings) {
  near.disconnect();
  const g = el('div', { className: 'grid' }); let last = '';
  list.forEach((f, i) => { if (headings) { const m = month.format(f.mtime || 0); if (m !== last) g.append(el('h2', {}, last = m)); } g.append(tile(f, i)); });
  const tiles = [...g.querySelectorAll('.tile')]; let t0 = null, block = 0, timer, raf;
  const at = (x, y) => document.elementFromPoint(x, y)?.closest?.('.tile');
  const paint = () => { for (const t of tiles) { const on = !!S.sel?.has(t.dataset.id); t.classList.toggle('on', on); S.sel ? t.setAttribute('aria-pressed', on) : t.removeAttribute('aria-pressed'); } rehead(); bar(list); };
  const range = () => {
    const t = at(t0.lx, t0.ly); if (!t || t === t0.last) return; t0.last = t; const a = t0.i, b = +t.dataset.i; S.sel = new Set(t0.base);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) t0.add ? S.sel.add(list[i].id) : S.sel.delete(list[i].id);
    paint();
  };
  const roll = () => { if (t0?.mode !== 'drag') return; const v = t0.ly < 110 ? -10 : t0.ly > innerHeight - 150 ? 10 : 0; if (v) { scrollBy(0, v); range(); } raf = requestAnimationFrame(roll); };
  const drag = () => { t0.mode = 'drag'; t0.last = null; t0.base = new Set(S.sel); t0.add = !S.sel.has(list[t0.i].id); range(); raf = requestAnimationFrame(roll); };
  g.addEventListener('touchstart', e => {
    clearTimeout(timer); const t = e.target.closest('.tile'); if (!t || e.touches.length > 1) return void (t0 = null);
    const { clientX: x, clientY: y } = e.touches[0]; t0 = { x, y, lx: x, ly: y, i: +t.dataset.i, mode: null };
    if (!S.sel) timer = setTimeout(() => { if (t0 && !t0.mode) { S.sel = new Set(); drag(); } }, 450);
  }, { passive: true });
  g.addEventListener('touchmove', e => {
    if (!t0) return; const { clientX: x, clientY: y } = e.touches[0]; t0.lx = x; t0.ly = y;
    const dx = Math.abs(x - t0.x), dy = Math.abs(y - t0.y);
    if (!t0.mode && (dx > 8 || dy > 8)) { clearTimeout(timer); if (S.sel && dx > dy) drag(); else t0.mode = 'scroll'; }
    if (t0.mode === 'drag') { if (e.cancelable) e.preventDefault(); range(); }
  }, { passive: false });
  const stop = () => { clearTimeout(timer); cancelAnimationFrame(raf); if (t0?.mode === 'drag') block = Date.now(); t0 = null; };
  g.addEventListener('touchend', stop); g.addEventListener('touchcancel', stop);
  g.addEventListener('contextmenu', e => e.preventDefault());
  g.addEventListener('click', e => {
    const t = e.target.closest('.tile'); if (!t || Date.now() - block < 400) return;
    if (!S.sel) return viewer(list, +t.dataset.i);
    S.sel.has(t.dataset.id) ? S.sel.delete(t.dataset.id) : S.sel.add(t.dataset.id); paint();
  });
  g.paint = paint; return g;
}

/* --- barre --- */
let current = null;
function bar(list) {
  document.getElementById('bar')?.remove();
  const b = el('nav', { id: 'bar' }), n = S.sel?.size || 0, act = (t, f, c = '', off = !n) => { const x = btn(t, f, c); x.disabled = off; return x; };
  if (S.adding) b.append(act(n ? `Aggiungi ${n}` : 'Aggiungi', async () => {
    const id = S.adding, add = [...S.sel]; await saveAlbums(S.albums.map(a => a.id === id ? { ...a, items: [...a.items, ...add] } : a)); S.adding = null; S.sel = null; S.tab = 'alb'; S.album = id; await home();
  }, 'main'), act('Annulla', () => { S.album = S.adding; S.adding = null; S.sel = null; S.tab = 'alb'; render(); }, '', false));
  else if (S.mix) b.append(act(S.mix.size > 1 ? `Porta ${S.mix.size} album in…` : 'Porta in…', () => pour([...S.mix]), 'main', !S.mix.size), act('Annulla', () => { S.mix = null; render(true); }, '', false));
  else if (S.sel) {
    const zip = n && [...S.sel].every(id => isZip(byId(id)));
    b.append(zip ? act('Estrai', () => unzip([...S.sel].map(byId))) : act('Album', () => toAlbum([...S.sel])), act('Salva fuori', () => exportFiles([...S.sel].map(byId))));
    if (S.album && S.album !== NONE) b.append(act('Togli', async () => { const s = S.sel; await saveAlbums(S.albums.map(a => a.id === S.album ? { ...a, items: a.items.filter(i => !s.has(i)) } : a)); S.sel = null; await home(); }));
    b.append(act('Elimina', () => removeFiles([...S.sel]), 'del'));
  } else for (const [k, t] of [['lib', 'Libreria'], ['alb', 'Album'], ['set', 'Impostazioni']]) {
    const x = el('button', { type: 'button', className: S.tab === k ? 'now' : '', onclick: () => { S.tab = k; S.album = null; render(); } }, t); if (S.tab === k) x.setAttribute('aria-current', 'page'); b.append(x);
  }
  if (!S.sel && !S.adding && !S.mix) b.append(btn('Chiudi', lock, 'lock'));
  document.body.append(b);
  const c = document.getElementById('count'); if (c) c.textContent = S.sel ? (n ? files(n) + (n === 1 ? ' selezionato' : ' selezionati') : 'Tocca o trascina il dito') : files(list?.length || 0);
}
let remake = null, headKey = '';
const hk = list => !S.sel ? 'no' : S.sel.size === list?.length ? 'all' : 'some';
function rehead() { const h = document.querySelector('#app > header'); if (h && remake && remake.key() !== headKey) h.replaceWith(remake()); }
function head(...a) { remake = () => makeHead(...a); remake.key = () => hk(a[1]); return remake(); }
function makeHead(title, list, ...more) {
  headKey = hk(list);
  const pickBtn = list?.length && !S.adding ? btn(S.sel ? 'Fine' : 'Seleziona', () => { S.sel = S.sel ? null : new Set(); current?.paint(); }, 'small') : null;
  const all = S.sel && list?.length ? btn(S.sel.size === list.length ? 'Nessuno' : 'Tutti', () => { S.sel = new Set(S.sel.size === list.length ? [] : list.map(f => f.id)); current?.paint(); }, 'small') : null;
  return el('header', {}, el('div', {}, el('h1', {}, title), el('p', { id: 'count', className: 'mute' })), el('div', { className: 'acts' }, ...(S.sel ? [] : more), all, pickBtn));
}
function screen(...k) { const y = scrollY; $app.replaceChildren(...k.filter(Boolean)); document.body.classList.add('app'); return y; }

/* --- schermate --- */
async function home() {
  if (owed) return lock();
  S.list = (await call('list')).filter(f => f.done).sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name, 'it', { numeric: true }));
  S.albums = await call('albums'); S.tries = await call('tries'); S.expect = await call('expect'); S.prot = await protection(false);
  if (S.album && !shelves().some(a => a.id === S.album)) S.album = null;
  await render(true); thumbLoop();
}
async function render(keep) {
  const y = await (S.tab === 'set' ? settings() : S.tab === 'alb' ? (S.album ? albumView() : albumList()) : library());
  scrollTo(0, keep ? y : 0);
}
function library() {
  const list = S.filter === 'all' ? S.list : S.list.filter(f => S.filter === 'doc' ? !['image', 'video'].includes(kind(f)) : kind(f) === S.filter);
  const pick = el('input', { type: 'file', multiple: true, id: 'pick', onchange: e => { hold = false; addFiles([...e.target.files]); }, oncancel: () => { hold = false; } });
  const chips = el('div', { className: 'chips' }, ...[['all', 'Tutto'], ['image', 'Foto'], ['video', 'Video'], ['doc', 'Altri file']].map(([k, t]) => { const b = el('button', { type: 'button', className: S.filter === k ? 'now' : '', onclick: () => { S.filter = k; render(); } }, t); b.setAttribute('aria-pressed', S.filter === k); return b; }));
  current = grid(list, true);
  const y = screen(head(S.adding ? 'Scegli gli elementi' : 'Libreria', list, S.adding ? null : btn('Aggiungi', async () => {
    const r = await sheet('Aggiungi', [{ t: 'Da questo iPhone', v: 'pick', c: 'main' }, { t: 'Pacchetti AirDrop', v: 'packs' }, { t: 'Ricevi sullo stesso Wi-Fi', v: 'recv' }]);
    if (r === 'pick') { hold = true; pick.click(); } if (r === 'packs') pickPacks(); if (r === 'recv') receiveScreen();
  }, 'small main')), pick, S.adding || !S.expect.length ? null : btn('Invio da completare: guarda che cosa manca', () => packResult(S.expect), 'del'), S.adding || !newTries() ? null : btn(nf.format(newTries()) + (newTries() === 1 ? ' tentativo' : ' tentativi') + ' con password sbagliata: guarda', triesScreen, 'del'), S.prot ? null : p('NON protetti dalla pulizia automatica: vedi Impostazioni', 'bad'), chips, el('p', { id: 'prep', className: 'mute' }),
    list.length ? current : p(S.list.length ? 'Nessun elemento di questo tipo.' : 'Ancora vuota. Tocca «Aggiungi» per iniziare.', 'mute'));
  current.paint(); return y;
}
/* file arrivati con il nome della cartella, prima che gli album fossero automatici */
const skipped = () => { try { return JSON.parse(localStorage.getItem('sciolti')) || []; } catch { return []; } };      // solo codici casuali, niente nomi
function skipLoose(ids) { try { localStorage.setItem('sciolti', JSON.stringify([...new Set([...skipped(), ...ids])])); } catch { } }      // album eliminato apposta: non riproporlo
function loose() {
  const used = new Set([...S.albums.flatMap(a => a.items), ...skipped()]), m = new Map();
  for (const f of S.list) if (f.name.includes('/') && !used.has(f.id)) { const n = f.name.split('/')[0]; m.has(n) ? m.get(n).push(f.id) : m.set(n, [f.id]); }
  return m;
}
/* «Nessun album» non e' un album salvato: e' l'elenco di cio' che non sta in nessun altro, e sparisce quando e' vuoto */
const NONE = 'nessuno';
function noAlbum() {
  const used = new Set(S.albums.flatMap(a => a.items)), items = S.list.filter(f => !used.has(f.id)).map(f => f.id);
  return items.length ? { id: NONE, name: 'Nessun album', items } : null;
}
const shelves = () => [noAlbum(), ...S.albums].filter(Boolean);
function albumList() {
  near.disconnect(); current = null; remake = null; const all = shelves();
  const cards = all.map(a => {
    const cover = a.items.map(byId).find(f => f?.th) || byId(a.items[0]), box = el('span', { className: 'tile' }, ph(cover), el('span', { className: 'ck' }));
    const t = el('button', { type: 'button', className: a.id === NONE ? 'alb none' : 'alb', onclick: () => { if (!S.mix) { S.album = a.id; return render(); } S.mix.has(a.id) ? S.mix.delete(a.id) : S.mix.add(a.id); mark(); bar(); } }, box, el('strong', {}, a.name), el('span', { className: 'mute' }, files(a.items.length)));
    const mark = () => { const on = S.mix.has(a.id); box.classList.toggle('on', on); box.setAttribute('aria-pressed', on); t.setAttribute('aria-pressed', on); };
    if (S.mix) mark(); else press(t, () => albumMenu(a));
    if (cover) { box.dataset.id = cover.id; near.observe(box); } return t;
  });
  const y = screen(el('header', {}, el('div', {}, el('h1', {}, S.mix ? 'Scegli gli album' : 'Album')), S.mix ? null : el('div', { className: 'acts' }, all.length > 1 ? btn('Unisci', () => { S.mix = new Set(); render(true); }, 'small') : null, btn('Nuovo album', async () => { const id = await createAlbum([]); if (id) { S.album = id; render(); } }, 'small main'))),
    !S.mix && loose().size ? el('div', { className: 'card' }, p(`${files([...loose().values()].flat().length)} arrivati da ${loose().size === 1 ? 'una cartella' : nf.format(loose().size) + ' cartelle'} non sono in nessun album.`), btn(loose().size === 1 ? 'Crea l’album' : 'Crea un album per cartella', async () => {
      await saveAlbums([...S.albums, ...[...loose()].map(([n, items]) => { let free = n; for (let k = 2; S.albums.some(a => a.name === free); k++) free = n + ' ' + k; return { id: newId(), name: free, items }; })]); render();
    }, 'main')) : null,
    cards.length ? p(S.mix ? 'Tocca quelli da mettere insieme, poi «Porta in…».' : 'Tieni premuto un album per spostarne il contenuto, rinominarlo o eliminarlo.', 'mute') : null,
    cards.length ? el('div', { className: 'albs' }, ...cards) : p('Ancora nessun album. Un elemento può stare in più album senza occupare altro spazio.', 'mute'));
  bar(); return y;
}
/* riversa uno o piu' album in un altro: un'unica scrittura, quindi o riesce tutta o non cambia nulla.
   'also' ricorda gli invii di origine: un invio ripreso dopo continua nell'album di arrivo. */
async function pour(ids) {
  const src = shelves().filter(a => ids.includes(a.id)), one = src.length === 1, rest = S.albums.filter(a => !one || a.id !== src[0].id);
  const to = await sheet(one ? `Porta il contenuto di «${src[0].name}» in` : `Porta ${src.length} album in`, [{ t: 'Nuovo album', v: 'new', c: 'main' }, ...rest.map(a => ({ t: `${a.name} (${files(a.items.length)})`, v: a.id }))]); if (!to) return false;
  const name = to === 'new' ? await askName('Nuovo album') : S.albums.find(a => a.id === to).name; if (!name) return false;
  const gone = src.filter(a => a.id !== to && a.id !== NONE), add = [...new Set(src.filter(a => a.id !== to).flatMap(a => a.items))];
  const say = gone.length === 1 ? `L’album «${gone[0].name}» sparisce.` : gone.length ? `Spariscono ${gone.length} album: ${gone.map(a => `«${a.name}»`).join(', ')}.` : '';
  if (!await sheet(`Portare ${files(add.length)} in «${name}»?`, [{ t: 'Sì, porta tutto', v: 1, c: 'main' }], p(say + ' Nessun file viene cancellato.', 'mute'))) return false;
  const out = new Set(gone.map(a => a.id)), also = gone.flatMap(a => [a.from, 'album:' + a.id, ...(a.also || [])]).filter(Boolean);
  const join = a => ({ ...a, items: [...a.items, ...add], also: [...(a.also || []), ...also] });
  await saveAlbums(to === 'new' ? [...S.albums.filter(a => !out.has(a.id)), join({ id: newId(), name, items: [] })] : S.albums.filter(a => !out.has(a.id)).map(a => a.id === to ? join(a) : a));
  S.mix = null; S.album = null; await render(true); note2(`Fatto: ${files(add.length)} in «${name}».`); return true;
}
async function albumMenu(a) {
  const n = a.items.length, move = n ? [{ t: 'Porta tutto in un altro album', v: 'move' }] : [];
  if (a.id === NONE) { if (await sheet(a.name, move, p('Qui ci sono i file che non stanno in nessun album. Quando non ce ne sono più, sparisce.', 'mute'))) await pour([a.id]); return; }
  const r = await sheet(a.name, [...move, { t: 'Rinomina', v: 'ren' }, { t: 'Elimina album', v: 'del', c: 'del' }], p(n ? `Eliminando l’album, ${n === 1 ? 'il suo file resta' : `i suoi ${nf.format(n)} file restano`} nella Libreria.` : 'L’album è vuoto.', 'mute'));
  if (r === 'move') await pour([a.id]);
  if (r === 'ren') { const t = await askName('Rinomina album', a.name); if (t) { await saveAlbums(S.albums.map(x => x.id === a.id ? { ...x, name: t } : x)); render(true); } }
  if (r === 'del') {
    await saveAlbums(S.albums.filter(x => x.id !== a.id)); skipLoose(a.items); S.album = null; await render(true); note2(n ? 'Album eliminato. I file sono nella Libreria.' : 'Album eliminato.');
  }
}
/* tenere premuto un album (o clic destro) apre il suo menu; al rilascio non deve anche aprirlo */
function press(t, f) {
  let timer, x, y, fired = false; const run = () => { clearTimeout(timer); if (fired) return; fired = true; t.classList.remove('hold'); Promise.resolve(f()).catch(e => note(e.message)).finally(() => { fired = false; }); };
  let held = false;
  t.addEventListener('touchstart', e => { held = false; clearTimeout(timer); t.classList.remove('hold'); if (e.touches.length > 1) return; ({ clientX: x, clientY: y } = e.touches[0]); t.classList.add('hold'); timer = setTimeout(() => { held = true; run(); }, 450); }, { passive: true });
  t.addEventListener('touchmove', e => { const o = e.touches[0]; if (Math.hypot(o.clientX - x, o.clientY - y) > 8) { clearTimeout(timer); t.classList.remove('hold'); } }, { passive: true });
  t.addEventListener('touchend', e => { clearTimeout(timer); t.classList.remove('hold'); if (held && e.cancelable) e.preventDefault(); });
  t.addEventListener('touchcancel', () => { clearTimeout(timer); t.classList.remove('hold'); });
  t.addEventListener('contextmenu', e => { e.preventDefault(); held = true; run(); });
  return t;
}
function albumView() {
  const a = shelves().find(x => x.id === S.album); if (!a) { S.album = null; return albumList(); } const list = a.items.map(byId).filter(Boolean);
  current = grid(list, false);
  const y = screen(btn('‹ Album', () => { S.album = null; S.sel = null; render(); }, 'small back'), head(a.name, list, a.id === NONE ? null : btn('Aggiungi', () => { S.adding = a.id; S.sel = new Set(); S.tab = 'lib'; S.filter = 'all'; render(); }, 'small main'), btn('Altro', () => albumMenu(a), 'small')), list.length ? current : p('Album vuoto. Tocca «Aggiungi» per scegliere gli elementi.', 'mute'));
  current.paint(); return y;
}
async function settings() {
  const u = await call('usage'); near.disconnect(); current = null; remake = null;
  const y = screen(el('header', {}, el('h1', {}, 'Impostazioni')),
    el('div', { className: 'card' }, el('div', { className: 'big', id: 'gb' }, gb(u.disk)), p(exact(u.disk) + ' occupati sul telefono, anteprime comprese', 'mute'),
      p(`${files(u.done)}, contenuto originale ${exact(u.content)}`, 'mute'), u.partial ? p(`${files(u.partial)} a metà: ripeti il caricamento per completare`, 'bad') : null,
      u.quota ? p('Spazio che Safari dichiara: circa ' + gb(u.quota) + '. È una cifra indicativa e cresce quando aggiungi file.', 'mute') : null),
    el('div', { className: 'card' }, S.prot ? p('Protetti dalla pulizia automatica', 'ok') : p('NON protetti dalla pulizia automatica', 'bad'),
      p(S.prot ? 'L’iPhone ha confermato la protezione adesso.' : 'L’iPhone potrebbe cancellare i dati se manca spazio. Non caricare file importanti.', 'mute'),
      S.prot ? null : btn('Chiedi la protezione', async () => { await protection(true); await home(); })),
    el('h2', {}, 'Con AirDrop'), btn('Importa pacchetti AirDrop', pickPacks), S.list.length ? btn('Invia tutto con AirDrop', () => sendPacks(outItems(), home, outAlbums(), () => call('packCode', [Pack.newCode()]))) : null,
    el('h2', {}, 'Sullo stesso Wi-Fi'), btn('Ricevi da Mac o da un altro iPhone', receiveScreen), S.list.length ? btn('Invia tutto a un altro iPhone', () => sendScreen(outItems(), home, null, outAlbums())) : null,
    el('h2', {}, 'Sicurezza'),
    btn('Password sbagliate' + (S.tries.list.length ? ': ' + nf.format(S.tries.list.length) : ''), triesScreen), btn('Cambia password', pwScreen), btn('Distruggi tutto', wipeScreen, 'del'), p('Il quaderno si chiude ogni volta che esci. Se l’iPhone mostra il contenuto nell’anteprima delle app, tocca «Chiudi» prima di uscire. Dopo 5 password sbagliate di fila bisogna aspettare sempre di più, da 3 a 48 ore; alla decima si cancella tutto.', 'mute'), p('Versione ' + VERSION, 'mute'));
  bar(); return y;
}

/* --- azioni --- */
const outItems = () => S.list.map(f => ({ ...f, read: i => call('readChunk', [f.id, i]) }));
const outAlbums = () => S.albums.map(a => ({ name: a.name, from: a.from || 'album:' + a.id, keys: a.items.map(i => byId(i)?.key).filter(Boolean) }));
async function createAlbum(items) { const n = await askName('Nuovo album'); if (!n) return null; const id = newId(); await saveAlbums([...S.albums, { id, name: n, items }]); return id; }
async function toAlbum(ids) {
  const r = await sheet('Aggiungi a un album', [{ t: 'Nuovo album', v: 'new', c: 'main' }, ...S.albums.map(a => ({ t: a.name, v: a.id }))]); if (!r) return false;
  if (r === 'new') { if (!await createAlbum(ids)) return false; } else await saveAlbums(S.albums.map(a => a.id === r ? { ...a, items: [...a.items, ...ids] } : a));
  const here = !viewing && S.albums.find(a => a.id === S.album);
  if (here && here.id !== r && await sheet(`Toglierli da «${here.name}»?`, [{ t: 'Sì, spostali', v: 1, c: 'main' }, { t: 'No, tienili in tutti e due', v: 2 }]) === 1) { const s = new Set(ids); await saveAlbums(S.albums.map(a => a.id === here.id ? { ...a, items: a.items.filter(i => !s.has(i)) } : a)); }
  S.sel = null; if (!viewing) await home(); return true;
}
async function removeFiles(ids) {
  const r = await sheet(ids.length === 1 ? 'Eliminare questo file?' : `Eliminare ${files(ids.length)}?`, [{ t: 'Elimina per sempre', v: 1, c: 'del' }], p('Spariscono dal quaderno e da tutti gli album. Non si possono recuperare.', 'mute')); if (!r) return false;
  await call('del', [ids]); S.sel = null; await home(); return true;
}
async function exportFiles(fs) {
  const st = p('', 'mute'), d = el('dialog', { className: 'sheet' }, el('h2', {}, 'Salva fuori dal quaderno'), st); let off = false;
  const close = () => { off = true; d.close(); d.remove(); }; d.addEventListener('cancel', e => { e.preventDefault(); close(); });
  d.append(el('button', { type: 'button', onclick: close }, 'Annulla')); document.body.append(d); d.showModal();
  try {
    const out = await working(async () => { const o = []; for (const [i, f] of fs.entries()) { if (off) return null; o.push(new File([await wholeBlob(f, (a, n) => st.textContent = `Preparo ${i + 1} di ${fs.length} (${Math.round(a / n * 100)}%)`)], base(f), { type: typeOf(f), lastModified: f.mtime })); } return o; });
    if (owed) return lock();
    if (!out || off) return;
    st.textContent = 'La copia salvata fuori non è cifrata.'; st.className = 'bad';
    st.after(btn('Salva adesso', async () => {
      if (navigator.canShare?.({ files: out })) { hold = true; try { await navigator.share({ files: out }); } catch (e) { if (e.name !== 'AbortError') throw e; return; } finally { hold = false; if (document.hidden) lock(); } }
      else for (const f of out) { const u = URL.createObjectURL(f); el('a', { href: u, download: f.name }).click(); setTimeout(() => URL.revokeObjectURL(u), 60000); }
      close();
    }, 'main'));
  } catch (e) { close(); throw e; }
}

/* --- schermo intero: si scorre di lato --- */
function viewer(list, start) {
  viewing = true; let i = start, tick;
  const strip = el('div', { className: 'strip' }), pages = list.map(() => el('div', { className: 'page' })), ttl = el('p'), sub = el('p', { className: 'mute' }), v = el('section', { id: 'viewer' }), state = new Map();
  v.setAttribute('role', 'dialog'); v.setAttribute('aria-label', 'Schermo intero');
  strip.append(...pages);
  const clear = n => { const s = state.get(n); if (!s) return; state.delete(n); s.off = true; const m = pages[n].querySelector('video,audio'); if (m) { m.pause(); m.removeAttribute('src'); m.load(); } if (s.u) URL.revokeObjectURL(s.u); pages[n].replaceChildren(); };
  const load = async n => {
    if (n < 0 || n >= list.length || state.has(n)) return; const s = {}, f = list[n], k = kind(f), pg = pages[n]; state.set(n, s);
    const plain = t => pg.replaceChildren(el('div', { className: 'card' }, p(base(f)), p(t, 'mute')));
    if (k === 'image') {
      pg.replaceChildren(p('Apro…', 'mute'));
      try { const u = URL.createObjectURL(await wholeBlob(f)); if (s.off) return URL.revokeObjectURL(u); s.u = u; const im = el('img', { alt: base(f), draggable: false }); im.onerror = () => plain('Questo formato non si può mostrare. Usa «Salva fuori».'); im.src = u; pg.replaceChildren(im); } catch (e) { if (!s.off) plain(e.message); }
    } else if (isZip(f)) pg.replaceChildren(el('div', { className: 'card' }, p(base(f)), p('Il contenuto va in un album nuovo, sempre cifrato. Serve spazio libero almeno pari ai file estratti.', 'mute'), btn('Estrai', () => unzip([f]), 'main')));
    else if (k === 'doc') plain('Per aprirlo usa «Salva fuori».');
    else {
      const m = el(k, { controls: true, preload: 'metadata' }); m.setAttribute('playsinline', ''); m.onerror = () => !s.off && plain('Questo formato non si può riprodurre. Usa «Salva fuori».');
      m.src = 'stream/' + f.id + (k === 'video' ? '#t=0.001' : '');   // cosi' iPhone mostra il primo fotogramma
      pg.replaceChildren(m);
    }
  };
  const go = n => { if (state.has(i) && n !== i) pages[i].querySelector('video,audio')?.pause(); i = n; const f = list[i]; ttl.textContent = base(f); sub.textContent = `${i + 1} di ${list.length} · ${human(f.size)}`; for (const k of [...state.keys()]) if (Math.abs(k - i) > 1) clear(k); load(i).then(() => { load(i + 1); load(i - 1); }); };
  const close = () => { clearTimeout(tick); for (const k of [...state.keys()]) clear(k); v.remove(); removeEventListener('keydown', key); removeEventListener('resize', fit); document.body.classList.remove('full'); viewing = false; };
  const move = d => { const n = Math.max(0, Math.min(list.length - 1, i + d)); strip.scrollTo({ left: n * strip.clientWidth }); };
  const key = e => { if (document.querySelector('dialog[open]')) return; if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') move(1); if (e.key === 'ArrowLeft') move(-1); };
  const fit = () => { strip.scrollLeft = i * strip.clientWidth; };
  v.addEventListener('chiudi', close);
  strip.addEventListener('scroll', () => { clearTimeout(tick); tick = setTimeout(() => { if (!strip.clientWidth) return; const n = Math.max(0, Math.min(list.length - 1, Math.round(strip.scrollLeft / strip.clientWidth))); if (n !== i) go(n); }, 90); });
  v.append(el('header', {}, btn('‹ Indietro', close, 'small'), el('div', {}, ttl, sub), btn('Chiudi', lock, 'small lock')), strip, el('nav', {}, btn('Album', async () => { if (await toAlbum([list[i].id])) note2('Aggiunto all’album'); }), btn('Salva fuori', () => exportFiles([list[i]])), btn('Elimina', async () => { const f = list[i]; if (await removeFiles([f.id])) close(); }, 'del')));
  document.body.append(v); document.body.classList.add('full'); addEventListener('keydown', key); addEventListener('resize', fit); fit(); go(i);
}
function note2(t) { note(t); const n = document.getElementById('note'); n.className = 'ok'; setTimeout(() => n.remove(), 2500); }
