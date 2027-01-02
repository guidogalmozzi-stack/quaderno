'use strict';
/* Tutto cio' che tocca il disco passa da qui.
   AES-256-GCM a blocchi da 1 MiB, una chiave diversa per ogni file (HKDF),
   chiave principale casuale protetta dalla password (PBKDF2-SHA256). */
const CH = 1048576, REC = CH + 28, ITER = 1000000;
const te = new TextEncoder(), td = new TextDecoder();
let master = null, dir = null;
const files = new Map();   // id -> {id,key,name,size,type,mtime,done,chain}
let albums = [], albumSlot = null;   // {n,seq}
const open = new Map();    // id -> sync handle
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const chunks = size => Math.ceil(size / CH);

async function root() {
  return dir ||= await (await navigator.storage.getDirectory()).getDirectoryHandle('quaderno', { create: true });
}
async function readSmall(name) {
  try { return new Uint8Array(await (await (await (await root()).getFileHandle(name)).getFile()).arrayBuffer()); }
  catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
}
async function writeSmall(name, bytes) {
  const h = await (await (await root()).getFileHandle(name, { create: true })).createSyncAccessHandle();
  try {
    h.truncate(0);
    if (h.write(bytes, { at: 0 }) !== bytes.length) throw new DOMException('Spazio esaurito', 'QuotaExceededError');
    h.flush();
  } finally { h.close(); }
}
async function rm(name) {
  try { await (await root()).removeEntry(name); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

/* --- password --- */
async function headers() {
  const out = [];
  for (const n of ['h0', 'h1']) {
    const b = await readSmall(n);
    if (!b) continue;
    try { const j = JSON.parse(td.decode(b)); if (j.v === 1 && j.wrap) out.push({ n, ...j }); } catch { /* scrittura interrotta */ }
  }
  return out.sort((a, b) => b.seq - a.seq);
}
async function kek(pw, salt, iter) {
  const k = await crypto.subtle.importKey('raw', te.encode(pw.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function writeHeader(raw, pw, prev) {
  const salt = rnd(16), iv = rnd(12);
  const wrap = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await kek(pw, salt, ITER), raw);
  const n = prev && prev.n === 'h0' ? 'h1' : 'h0';
  await writeSmall(n, te.encode(JSON.stringify({ v: 1, seq: prev ? prev.seq + 1 : 1, iter: ITER, salt: b64(salt), iv: b64(iv), wrap: b64(wrap) })));
  const back = (await headers()).find(h => h.n === n);
  if (hex(await unwrap(back, pw)) !== hex(raw)) throw new Error('Verifica della password non riuscita');
  if (prev) await rm(prev.n);
}
async function unwrap(h, pw) {
  // solo la decifratura respinta vuol dire password sbagliata: ogni altro errore non deve contare come tentativo
  const iv = unb(h.iv), salt = unb(h.salt), wrap = unb(h.wrap);
  if (iv.length !== 12 || salt.length !== 16 || wrap.length !== 48) throw new Error('Dati della password rovinati');
  const k = await kek(pw, salt, h.iter);
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, wrap)); }
  catch (e) { throw e.name === 'OperationError' ? Object.assign(new Error('Password sbagliata'), { wrong: true }) : e; }
}
/* errori di fila, riscritti sul posto: resistono alla chiusura dell'app e allo spazio esaurito.
   'tc' = errori (1 byte), attesa che manca in ms, ora del server a cui si riferisce (0 = non nota).
   L'attesa si misura con l'ora del server e non con l'orologio del telefono, che chiunque puo' spostare;
   senza rete conta solo il tempo passato con l'app aperta. */
const MAX = 10, HOUR = 3600000, WAIT = { 5: 3 * HOUR, 6: 6 * HOUR, 7: 12 * HOUR, 8: 24 * HOUR, 9: 48 * HOUR };
let tick = performance.now();
async function wrongRead() {
  const b = await readSmall('tc'), n = b?.length && b[0] <= MAX ? b[0] : 0, max = WAIT[n] || 0;
  if (!max || b.length < 17) return { n, wait: 0, ref: 0 };          // un solo byte: errori contati prima delle attese
  const d = new DataView(b.buffer, b.byteOffset), wait = d.getFloat64(1), ref = d.getFloat64(9);
  return { n, wait: wait >= 0 && wait <= max ? wait : max, ref: ref > 0 && ref < 1e14 ? ref : 0 };
}
async function setWrong(n, wait = WAIT[n] || 0, ref = 0) {
  const b = new Uint8Array(17), d = new DataView(b.buffer); b[0] = n; d.setFloat64(1, wait); d.setFloat64(9, ref);
  const h = await (await (await root()).getFileHandle('tc', { create: true })).createSyncAccessHandle();
  try { if (h.write(b, { at: 0 }) < 1) throw new DOMException('Spazio esaurito', 'QuotaExceededError'); h.flush(); } finally { h.close(); }
  tick = performance.now();
}
async function serverTime() {
  try {
    const r = await fetch('manifest.webmanifest?ora=' + hex(rnd(8)), { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    return Date.parse(r.headers.get('date')) || 0;
  } catch { return 0; }
}
/* aggiorna e restituisce l'attesa che manca */
async function waiting() {
  let { n, wait, ref } = await wrongRead(), net = true;
  if (wait > 0) {
    const now = await serverTime(), open = Math.max(0, performance.now() - tick); net = !!now;
    wait = Math.max(0, wait - (now && ref ? Math.max(0, now - ref) : open));
    ref = now ? Math.max(now, ref) : ref && ref + open;
    await setWrong(n, wait, ref).catch(() => { });
  }
  return { left: MAX - n, wait, net, next: WAIT[n + 1] || 0 };
}
async function useMaster(raw) {
  master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  raw.fill(0);
}
const keys = new Map();
async function fileKey(id) {
  if (!keys.has(id)) {
    if (!master) throw new Error('Quaderno chiuso');
    if (keys.size > 200) keys.clear();
    keys.set(id, await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(id), info: te.encode('file') }, master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
  }
  return keys.get(id);
}
async function seal(id, label, data) {
  const iv = rnd(12), out = new Uint8Array(data.byteLength + 28);
  out.set(iv);
  out.set(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(id + '|' + label) }, await fileKey(id), data)), 12);
  return out;
}
async function unseal(id, label, rec) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.subarray(0, 12), additionalData: te.encode(id + '|' + label) }, await fileKey(id), rec.subarray(12));
}

/* --- file --- */
/* 'ix' e' solo una copia cifrata, in un pezzo unico, delle schede .m e .d: leggerne una invece di migliaia rende rapida l'apertura.
   Comanda sempre quello che c'e' sul disco: le schede non presenti nella copia si leggono una per una, e se la copia manca o e' rovinata si rifa'. */
let stale = false;
async function pool(list, f, n = 24) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await f(list[i++]); })); }
async function readIndex() {
  try { const b = await readSmall('ix'); return new Map(b ? JSON.parse(td.decode(await unseal('indice', 'i', b))) : []); } catch { return new Map(); }
}
async function writeIndex() {
  await writeSmall('ix', await seal('indice', 'i', te.encode(JSON.stringify([...files.values()].map(({ th, ...f }) => [f.id, f]))))); stale = false;
}
async function load() {
  files.clear();
  const names = [];
  for await (const n of (await root()).keys()) names.push(n);
  const has = new Set(names), ids = names.filter(n => n.endsWith('.m')).map(n => n.slice(0, -2)), ix = has.has('ix') ? await readIndex() : new Map(), got = new Map();
  let unreadable = 0; stale = ix.size !== ids.length;
  await pool(ids, async id => {
    const c = ix.get(id), d = has.has(id + '.d'), th = has.has(id + '.t');
    if (c && c.id === id && !!c.done === d) return void got.set(id, { ...c, th });
    stale = true;
    try {
      const m = JSON.parse(td.decode(await unseal(id, 'm', await readSmall(id + '.m'))));
      const f = { id, ...m, done: false, chain: null, th };
      if (d) {
        try { f.chain = td.decode(await unseal(id, 'd', await readSmall(id + '.d'))); f.done = true; } catch { /* resta incompleto */ }
      }
      got.set(id, f);
    } catch { unreadable++; }
  });
  for (const id of ids) if (got.has(id)) files.set(id, got.get(id));
  if (!await loadAlbums(has)) unreadable++;
  return unreadable;
}
/* album: un solo elenco cifrato, scritto a turno in due posti cosi' una scrittura interrotta non lo rovina */
async function loadAlbums(has) {
  albums = []; albumSlot = null; let bad = 0;
  for (const n of ['a0', 'a1']) if (has.has(n)) {
    try {
      const j = JSON.parse(td.decode(await unseal('album', 'a', await readSmall(n))));
      if (!albumSlot || j.seq > albumSlot.seq) { albumSlot = { n, seq: j.seq }; albums = j.albums; }
    } catch { bad++; }
  }
  for (const a of albums) a.items = a.items.filter(id => files.has(id));
  return albumSlot || !bad;
}
async function storeAlbums() {
  const n = albumSlot && albumSlot.n === 'a0' ? 'a1' : 'a0', seq = albumSlot ? albumSlot.seq + 1 : 1;
  await writeSmall(n, await seal('album', 'a', te.encode(JSON.stringify({ seq, albums }))));
  albumSlot = { n, seq };
}
/* tentativi con password sbagliata: ad app chiusa si puo' solo scrivere (chiave pubblica in 'gp'),
   per leggerli serve la chiave privata 'gk', cifrata come tutto il resto */
const EC = { name: 'ECDH', namedCurve: 'P-256' };
let guardKey = null;
async function guardRead() { try { return JSON.parse(td.decode(await readSmall('gp'))); } catch { return null; } }
async function guardWrite(g) { await writeSmall('gp', te.encode(JSON.stringify(g))); }
async function guardOpen() {
  let jwk = null; const sealed = await readSmall('gk');
  if (sealed) try { jwk = JSON.parse(td.decode(await unseal('guard', 'k', sealed))); } catch { /* rovinata: se ne crea una nuova */ }
  if (!jwk) {
    jwk = await crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey(EC, true, ['deriveBits'])).privateKey);
    await writeSmall('gk', await seal('guard', 'k', te.encode(JSON.stringify(jwk))));
  }
  guardKey = await crypto.subtle.importKey('jwk', jwk, EC, false, ['deriveBits']);
  const g = await guardRead();
  if (!g || g.x !== jwk.x || g.y !== jwk.y) await guardWrite({ x: jwk.x, y: jwk.y, photo: !!g?.photo });
}
async function boxKey(priv, pub, name, salt) {
  const k = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('tentativo|' + name) }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function boxOpen(name) {
  const b = await readSmall(name), eph = b.subarray(0, 65);
  const k = await boxKey(guardKey, await crypto.subtle.importKey('raw', eph, EC, false, []), name, eph);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(65, 77) }, k, b.subarray(77));   // 8 byte data + jpeg
}
async function handle(id) {
  if (!open.has(id)) {
    if (open.size >= 4) closeOne(open.keys().next().value);
    open.set(id, await (await (await root()).getFileHandle(id + '.b', { create: true })).createSyncAccessHandle());
  }
  return open.get(id);
}
function closeOne(id) { const h = open.get(id); if (h) { open.delete(id); h.flush(); h.close(); } }
function need(id) { const f = files.get(id); if (!f) throw new Error('File non trovato'); return f; }
async function readChunk(id, i) {
  const f = need(id), len = Math.min(CH, f.size - i * CH) + 28, rec = new Uint8Array(len);
  if ((await handle(id)).read(rec, { at: i * REC }) !== len) throw new Error('Blocco mancante');
  return unseal(id, i, rec);
}
let hurry = false;
async function weigh() {
  let disk = 0; hurry = false; const hs = []; for await (const h of (await root()).values()) hs.push(h);
  await pool(hs, async h => { if (!hurry) disk += (await h.getFile()).size; }, 8);
  return hurry ? null : disk;
}
async function usage() {
  let disk = 0, n = 0;
  const hs = []; for await (const h of (await root()).values()) hs.push(h);
  await pool(hs, async h => { const z = (await h.getFile()).size; disk += z; n++; });
  let content = 0, done = 0;
  for (const f of files.values()) if (f.done) { content += f.size; done++; }
  const est = await navigator.storage.estimate().catch(() => ({}));
  return { disk, content, done, partial: files.size - done, quota: est.quota || 0, entries: n };
}
async function chainOf(id) {
  let c = new Uint8Array(32);
  for (let i = 0; i < chunks(need(id).size); i++) c = await step(c, await readChunk(id, i));
  return hex(c);
}
async function step(c, data) {
  const j = new Uint8Array(64); j.set(c); j.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 32);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', j));
}

/* pacchetti per AirDrop: file temporanei gia' cifrati, fuori dalla cartella del quaderno */
let packFile = null, packPos = 0;
async function packClean() { if (packFile) { packFile.close(); packFile = null; } try { await (await navigator.storage.getDirectory()).removeEntry('pacchi', { recursive: true }); } catch (e) { if (e.name !== 'NotFoundError') throw e; } }
/* invii in arrivo, non ancora completi */
async function readExpect() { const b = await readSmall('ex'); if (!b) return []; try { return JSON.parse(td.decode(await unseal('expect', 'e', b))); } catch { return []; } }
async function writeExpect(l) { l.length ? await writeSmall('ex', await seal('expect', 'e', te.encode(JSON.stringify(l)))) : await rm('ex'); }

const ops = {
  packClean,
  async packStart(name) {
    if (packFile) packFile.close();
    packFile = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('pacchi', { create: true })).getFileHandle(name, { create: true })).createSyncAccessHandle(); packFile.truncate(0); packPos = 0;
  },
  packWrite(buf) { const b = new Uint8Array(buf); if (packFile.write(b, { at: packPos }) !== b.length) throw new DOMException('Spazio esaurito', 'QuotaExceededError'); packPos += b.length; },
  packEnd() { if (packFile) { packFile.flush(); packFile.close(); packFile = null; } },
  /* codice dei pacchetti: resta lo stesso per un giorno, cosi' un blocco a meta' invio non lo cambia */
  async packCode(fresh) {
    const b = await readSmall('pc'); if (b) try { const j = JSON.parse(td.decode(await unseal('expect', 'c', b))); if (Date.now() - j.time < 86400000) return j.code; } catch { }
    await writeSmall('pc', await seal('expect', 'c', te.encode(JSON.stringify({ code: fresh, time: Date.now() })))); return fresh;
  },
  expect: readExpect,
  async expectSave(e) { await writeExpect([...(await readExpect()).filter(x => x.set !== e.set), e]); },
  async expectDrop(set) { await writeExpect((await readExpect()).filter(x => x.set !== set)); },
  /* per ogni chiave: -1 se il file e' completo e controllato, altrimenti i blocchi gia' scritti */
  async arrived(list) {
    const by = new Map([...files.values()].map(f => [f.key, f])), out = [];
    for (const k of list) { const f = by.get(k); out.push(!f ? 0 : f.done ? -1 : Math.floor((await handle(f.id)).getSize() / REC)); }
    return out;
  },
  async status() { let any = false; for await (const _ of (await root()).keys()) { any = true; break; } return { exists: (await headers()).length > 0, leftovers: any, ...await waiting().catch(() => ({ left: MAX, wait: 0, net: true, next: 0 })) }; },
  waiting,
  async create(pw) {
    if ((await usage()).entries) throw new Error('Ci sono ancora dati vecchi: distruggili prima');
    const raw = rnd(32);
    await writeHeader(raw, pw, null);
    await useMaster(raw); await guardOpen().catch(() => { });
  },
  async unlock(pw) {
    hurry = true;
    const hs = await headers();
    if (!hs.length) throw new Error('Nessun quaderno');
    // due intestazioni solo se un cambio password e' stato interrotto: vale quella che si apre
    let raw, used, other = null, before = null, n = 0;
    // il tentativo si segna prima della verifica: chiudere l'app a meta' non lo annulla.
    // Se il contatore non funziona, la password giusta deve aprire lo stesso.
    try {
      const w = await waiting(); if (w.wait > 0) return w;          // durante l'attesa non si verifica nessuna password
      before = MAX - w.left; n = Math.min(MAX, before + 1); await setWrong(n);
    } catch { /* vedi sopra */ }
    for (const h of hs) { try { raw = await unwrap(h, pw); used = h; break; } catch (e) { if (!e.wrong) other = e; } }
    if (!raw && other) { if (before !== null) await setWrong(before, 0).catch(() => { }); throw other; }
    if (!raw) {
      if (n >= MAX) { await ops.wipe(); return { wrong: true, wiped: true }; }
      return { wrong: true, left: MAX - n, wait: 0, net: true, next: 0, ...await waiting().catch(() => ({})) };
    }
    await setWrong(0).catch(() => { });
    for (const h of hs) if (h !== used) await rm(h.n);
    await useMaster(raw);
    const unreadable = await load();
    await guardOpen().catch(() => { });      // il registro non deve mai impedire di aprire i dati
    return { unreadable };
  },
  async changePw(oldPw, newPw) {
    const h = (await headers())[0];
    await writeHeader(await unwrap(h, oldPw), newPw, h);
  },
  async wipe() {
    for (const id of [...open.keys()]) closeOne(id);
    master = null; keys.clear(); files.clear(); albums = []; albumSlot = null; guardKey = null;
    await rm('h0'); await rm('h1'); await packClean().catch(() => { });           // senza questi, il resto e' gia' illeggibile
    const names = [];
    for await (const [n] of (await root()).entries()) names.push(n);
    for (const n of names) await rm(n);
    return usage();
  },
  usage,
  /* blocco: dimentica le chiavi dopo aver finito la scrittura in corso */
  shut() { for (const id of [...open.keys()]) closeOne(id); master = null; guardKey = null; keys.clear(); files.clear(); albums = []; albumSlot = null; },
  /* registra un tentativo; con lo stesso nome aggiunge poi la foto */
  async intrude(name, time, jpg) {
    const g = await guardRead(); if (!g) return null;
    name ||= 'x' + hex(rnd(16));
    const e = await crypto.subtle.generateKey(EC, true, ['deriveBits']), eph = new Uint8Array(await crypto.subtle.exportKey('raw', e.publicKey));
    const k = await boxKey(e.privateKey, await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: g.x, y: g.y }, EC, false, []), name, eph);
    const data = new Uint8Array(8 + (jpg ? jpg.byteLength : 0)), iv = rnd(12); new DataView(data.buffer).setFloat64(0, time); if (jpg) data.set(new Uint8Array(jpg), 8);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, data)), out = new Uint8Array(77 + ct.length);
    out.set(eph); out.set(iv, 65); out.set(ct, 77); await writeSmall(name, out);
    return { name, photo: g.photo };
  },
  async tries() {
    const list = []; let seen = 0;
    if (!guardKey) return { list, seen, photo: false };
    for await (const [n] of (await root()).entries()) if (/^x[0-9a-f]{32}$/.test(n)) {
      try { const b = await boxOpen(n); list.push({ name: n, time: new DataView(b).getFloat64(0), photo: b.byteLength > 8 }); } catch { list.push({ name: n, time: 0, photo: false }); }
    }
    const s = await readSmall('gs'); if (s) try { seen = +td.decode(await unseal('guard', 's', s)); } catch { }
    return { list: list.sort((a, b) => b.time - a.time), seen, photo: !!(await guardRead())?.photo };
  },
  async tryPhoto(n) { return (await boxOpen(n)).slice(8); },
  async triesSeen(t) { await writeSmall('gs', await seal('guard', 's', te.encode(String(t)))); },
  async triesDel(names) { for (const n of names) if (/^x[0-9a-f]{32}$/.test(n)) await rm(n); },
  async triesPhoto(on) { if (!master) throw new Error('Quaderno chiuso'); const g = await guardRead(); if (!g) throw new Error('Registro non disponibile'); await guardWrite({ ...g, photo: !!on }); },
  list() { return [...files.values()]; },
  readChunk,
  async del(ids) {
    for (const id of ids) {
      closeOne(id);
      await rm(id + '.d'); await rm(id + '.t'); await rm(id + '.b'); await rm(id + '.m');
      files.delete(id); keys.delete(id);
    }
    if (await readSmall('ix')) await writeIndex().catch(() => rm('ix'));          // i nomi dei file eliminati non restano nemmeno qui
    if (albums.some(a => a.items.some(id => !files.has(id)))) {
      for (const a of albums) a.items = a.items.filter(id => files.has(id));
      await storeAlbums();
    }
  },
  /* anteprima: cifrata con la chiave del suo file */
  async thumb(id) { const f = need(id); if (!f.th) return null; try { return await unseal(id, 't', await readSmall(id + '.t')); } catch { f.th = false; return null; } },
  async setThumb(id, buf) { const f = need(id); await writeSmall(id + '.t', await seal(id, 't', buf)); f.th = true; },
  async reindex() { if (master && stale) await writeIndex(); },
  albums() { return albums; },
  async setAlbums(list) {
    const old = albums;
    albums = list.map(a => ({ ...(a.from ? { from: String(a.from) } : {}), ...(a.also?.length ? { also: [...new Set(a.also.map(String))] } : {}), id: String(a.id), name: String(a.name).slice(0, 100), items: [...new Set(a.items)].filter(id => files.has(id)) }));
    try { await storeAlbums(); } catch (e) { albums = old; throw e; }
    return albums;
  },
  /* album in arrivo. Con 'from' (l'invio di origine) ogni invio resta separato anche a parita' di nome,
     e riprendere lo stesso invio continua nello stesso album, pure se e' stato rinominato. */
  async mergeAlbum(name, keysIn, from = null) {
    name = String(name).slice(0, 90) || 'Album';
    const byKey = new Map([...files.values()].filter(f => f.done).map(f => [f.key, f.id]));
    const ids = keysIn.map(k => byKey.get(k)).filter(Boolean);
    let a = albums.find(x => from ? x.from === from || 'album:' + x.id === from || x.also?.includes(from) : x.name === name);
    if (!a) {
      if (keysIn.length && !ids.length) return;
      let free = name; if (from) for (let n = 2; albums.some(x => x.name === free); n++) free = name + ' ' + n;
      albums.push(a = { ...(from ? { from: String(from) } : {}), id: hex(rnd(8)), name: free, items: [] });
    } else if (ids.every(id => a.items.includes(id))) return;
    a.items = [...new Set([...a.items, ...ids])];
    await storeAlbums();
  },
  /* ricezione: stessa strada per file scelti sul telefono e per quelli in arrivo */
  async begin(it) {
    let f = [...files.values()].find(x => x.key === it.key);
    if (!f) {
      f = { id: hex(rnd(16)), key: it.key, name: it.name, size: it.size, type: it.type, mtime: it.mtime };
      const { id, ...m } = f;
      await writeSmall(id + '.m', await seal(id, 'm', te.encode(JSON.stringify(m))));
      f.done = false; f.chain = null; f.th = false;
      files.set(id, f);
    }
    if (f.size !== it.size) throw new Error('Dimensione diversa');
    if (f.done) return { id: f.id, have: chunks(f.size), done: true };
    const h = await handle(f.id);
    let have = Math.min(chunks(f.size), Math.ceil(h.getSize() / REC));
    while (have > 0) { try { await readChunk(f.id, have - 1); break; } catch { have--; } }
    h.truncate(have ? Math.min(have * REC, f.size + have * 28) : 0);
    return { id: f.id, have, done: false };
  },
  async put(id, i, buf) {
    const f = need(id);
    if (f.done) throw new Error('File gia\' completo');
    if (buf.byteLength !== Math.min(CH, f.size - i * CH)) throw new Error('Blocco di misura sbagliata');
    const rec = await seal(id, i, buf), h = await handle(id);
    if (h.write(rec, { at: i * REC }) !== rec.length) throw new DOMException('Spazio esaurito', 'QuotaExceededError');
    if (i % 8 === 7) h.flush();
  },
  /* rilegge dal disco, decifra e confronta con l'impronta dell'originale */
  async finish(id, chain) {
    const f = need(id);
    if (f.done) return f.chain === chain ? 'ok' : 'conflict';
    let mine = null;
    closeOne(id);
    try { mine = await chainOf(id); } catch { /* blocco mancante o rovinato */ }
    if (mine !== chain) { (await handle(id)).truncate(0); return 'bad'; }
    closeOne(id);
    await writeSmall(id + '.d', await seal(id, 'd', te.encode(chain)));
    f.done = true; f.chain = chain;
    return 'ok';
  },
};
let q = Promise.resolve();
onmessage = e => {
  const { id, op, args } = e.data;
  if (op === 'weigh') return void weigh().catch(() => null).then(r => postMessage({ id, r }));       // fuori dalla coda: non deve far aspettare l'apertura
  q = q.then(async () => {
    try {
      const r = await ops[op](...args);
      postMessage({ id, r }, r instanceof ArrayBuffer ? [r] : []);
    } catch (x) {
      if (x.name === 'QuotaExceededError') x = new Error('Spazio esaurito: non ho cancellato nulla');
      postMessage({ id, err: x.message || String(x) });
    }
  });
};
