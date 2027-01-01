'use strict';
/* Passaggio con AirDrop: i file diventano pacchetti cifrati da mandare come file normali.
   Pacchetto: 'QPK1' + salt(16) + record [lunghezza u32][iv 12 + AES-256-GCM], con il numero del record autenticato.
   Ogni pacchetto contiene l'elenco completo dell'invio: chi riceve sa sempre che cosa manca. */
const Pack = (() => {
  const MAGIC = [81, 80, 75, 49], ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', te = new TextEncoder(), td = new TextDecoder();
  const SIZE = 500 * 1048576, EXT = '.quaderno';
  const newCode = () => [...crypto.getRandomValues(new Uint8Array(20))].map(x => ABC[x & 31]).join('');
  const clean = s => { const c = s.trim().replace(/^Q2\s+/i, '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (c.length !== 20 || [...c].some(x => !ABC.includes(x))) throw new Error('Codice non valido: sono 20 tra lettere e numeri'); return c; };
  const nice = c => c.match(/.{5}/g).join(' ');
  async function keyOf(code, salt) {
    const k = await crypto.subtle.importKey('raw', te.encode(code), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('pacchetto') }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const aad = n => new Uint8Array(new Uint32Array([n]).buffer);
  const blocks = size => Math.ceil(size / Link.CH);

  /* divide l'invio: cuts[k] = [file, blocco] da cui parte il pacchetto k */
  async function plan(items, albums = [], max = SIZE) {
    const cuts = [[0, 0]]; let used = 0;
    items.forEach((it, i) => {
      for (let c = 0; c < Math.max(1, blocks(it.size)); c++) {
        const b = Math.min(Link.CH, it.size - c * Link.CH);
        if (used && used + b > max) { cuts.push([i, c]); used = 0; }
        used += b;
      }
    });
    const list = items.map(x => [x.key, x.name, x.size]);
    return { set: await hashKey(JSON.stringify([max, list])), list, cuts, albums };      // stesso invio = stesso nome, anche se si ricomincia
  }
  const partOf = (cuts, i, c) => { let k = 0; while (k + 1 < cuts.length && (cuts[k + 1][0] < i || (cuts[k + 1][0] === i && cuts[k + 1][1] <= c))) k++; return k; };

  /* write(Uint8Array) -> Promise. Restituisce i file che non si sono potuti leggere. */
  async function make(pl, items, k, code, write, prog, chains) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), key = await keyOf(code, salt); let n = 0;
    const rec = async (type, data) => {
      const plain = new Uint8Array(1 + data.byteLength), iv = crypto.getRandomValues(new Uint8Array(12)); plain[0] = type; plain.set(new Uint8Array(data), 1);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(n++) }, key, plain)), out = new Uint8Array(16 + ct.length);
      new DataView(out.buffer).setUint32(0, 12 + ct.length); out.set(iv, 4); out.set(ct, 16); await write(out);
    };
    const json = o => rec(0, te.encode(JSON.stringify(o)));
    await write(new Uint8Array([...MAGIC, ...salt]));
    await json({ t: 'invio', part: k, ...pl });
    const skipped = [], [i0, c0] = pl.cuts[k], end = pl.cuts[k + 1] || [items.length, 0]; let bytes = 0;
    for (let i = i0; i < items.length && (i < end[0] || (i === end[0] && end[1] > 0)); i++) {
      const it = items[i], tot = blocks(it.size), from = i === i0 ? c0 : 0, to = i === end[0] ? end[1] : tot;
      await json({ t: 'file', key: it.key, name: it.name, size: it.size, type: it.type, mtime: it.mtime, from });
      try {
        const read = async c => { let b; try { b = await it.read(c); } catch (e) { throw Object.assign(e, { source: true }); } if (b.byteLength !== Math.min(Link.CH, it.size - c * Link.CH)) throw Object.assign(new Error('cambiato'), { source: true }); return b; };
        let h = new Uint8Array(32); const old = chains.get(it.key);
        if (from) { if (old?.at === from) h = old.h; else for (let c = 0; c < from; c++) h = await Link.step(h, await read(c)); }
        for (let c = from; c < to; c++) { const b = await read(c); h = await Link.step(h, b); await rec(1, b); bytes += b.byteLength; prog({ idx: i, n: items.length, name: it.name, bytes }); }
        if (to === tot) { chains.delete(it.key); await json({ t: 'end', chain: Link.hex(h) }); } else chains.set(it.key, { at: to, h });
      } catch (e) { if (!e.source) throw e; skipped.push(it.name); await json({ t: 'skip' }); }
    }
    await json({ t: 'fine' });
    return skipped;
  }
  const weight = (pl, k) => { let b = 0; const [i0, c0] = pl.cuts[k], e = pl.cuts[k + 1] || [pl.list.length, 0]; for (let i = i0; i < pl.list.length && i <= e[0]; i++) { const s = pl.list[i][2]; b += Math.min(s, i === e[0] ? e[1] * Link.CH : s) - (i === i0 ? Math.min(s, c0 * Link.CH) : 0); } return b; };

  /* lettura: null se nessun codice apre il pacchetto */
  async function open(file, codes) {
    const head = new Uint8Array(await file.slice(0, 20).arrayBuffer());
    if (head.length < 20 || MAGIC.some((x, i) => head[i] !== x)) throw new Error(`«${file.name}» non è un pacchetto di Quaderno, oppure è arrivato rovinato`);
    for (const code of codes) {
      const key = await keyOf(code, head.slice(4)); let pos = 20, n = 0;
      const next = async () => {
        const l = await file.slice(pos, pos + 4).arrayBuffer(); if (l.byteLength < 4) throw new Error('incompleto');
        const len = new DataView(l).getUint32(0); if (len < 29 || pos + 4 + len > file.size) throw new Error('incompleto');
        const b = new Uint8Array(await file.slice(pos + 4, pos + 4 + len).arrayBuffer());
        const d = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: aad(n) }, key, b.subarray(12)));
        pos += 4 + len; n++; return d[0] ? { t: 'dati', buf: d.slice(1).buffer } : JSON.parse(td.decode(d.subarray(1)));
      };
      let m; try { m = await next(); } catch (e) { if (e.name === 'OperationError') continue; throw new Error(`«${file.name}» è arrivato incompleto: mandalo di nuovo`); }
      return { file, code, next, info: m };
    }
    return null;
  }
  return { SIZE, EXT, newCode, clean, nice, plan, make, weight, open, partOf, blocks };
})();
const isPack = f => f.name.toLowerCase().endsWith(Pack.EXT);

/* --- invio --- */
async function packDir() { return (await navigator.storage.getDirectory()).getDirectoryHandle('pacchi', { create: true }); }
async function sendPacks(items, back, albums = [], keep) {
  if (owed) return lock();
  items = [...new Map(items.map(x => [x.key, x])).values()];
  const pl = await Pack.plan(items, albums, Pack.SIZE), N = pl.cuts.length, code = await keep(), chains = new Map(), skipped = new Set();
  const total = items.reduce((a, x) => a + x.size, 0), name = k => `Quaderno ${String(k + 1).padStart(String(N).length, '0')} di ${N}${Pack.EXT}`;
  const build = async k => {
    const pc = progressCard(`Preparo il pacchetto ${k + 1} di ${N}`), w = Pack.weight(pl, k); show(pc.node, p('Tieni aperta questa schermata.', 'mute'));
    await call('packStart', [name(k)]);
    try { (await working(() => Pack.make(pl, items, k, code, b => call('packWrite', [b.buffer], [b.buffer]), x => pc.set({ ...x, total: w }), chains))).forEach(x => skipped.add(x)); }
    catch (e) { await call('packEnd').catch(() => { }); await call('packClean'); throw e; }
    await call('packEnd');
    return new File([await (await (await packDir()).getFileHandle(name(k))).getFile()], name(k), { type: 'application/octet-stream' });
  };
  const codeCard = () => el('div', { className: 'card' }, el('h2', {}, 'Codice per aprirli'), qrCanvas('Q2 ' + code), el('p', { className: 'key' }, Pack.nice(code)), p('L’altro dispositivo lo chiede quando importa i pacchetti. Non mandarlo insieme a loro.', 'mute'));
  const warn = () => skipped.size ? el('div', { className: 'card' }, p(`${files(skipped.size)} non si possono leggere e non sono nei pacchetti:`, 'bad'), ...[...skipped].slice(0, 50).map(x => p(x))) : null;
  const expect = p(`Alla fine, sull’iPhone che riceve deve comparire «Arrivato tutto: ${nf.format(items.length)} file su ${nf.format(items.length)}».`);
  const quit = async () => { await call('packClean'); await back(); };
  const download = f => { const u = URL.createObjectURL(f); el('a', { href: u, download: f.name }).click(); setTimeout(() => URL.revokeObjectURL(u), 600000); };
  const fail = (e, again) => show(el('h1', {}, 'Interrotto'), p(e.message, 'bad'), p('Non è stato cancellato nulla.', 'mute'), btn('Riprova', again, 'main'), btn('Esci', quit));

  if (!unlocked) {      // Mac: tutti i pacchetti finiscono nella cartella Download
    const all = async () => {
      try { for (let k = 0; k < N; k++) { download(await build(k)); await new Promise(r => setTimeout(r, 800)); } } catch (e) { return fail(e, all); }
      show(el('h1', {}, N === 1 ? 'Pacchetto pronto' : `${nf.format(N)} pacchetti pronti`), warn(),
        el('div', { className: 'card' }, p('1. Nel Finder apri la cartella Download e seleziona ' + (N === 1 ? `«${name(0)}».` : `i ${nf.format(N)} file «Quaderno … di ${N}».`)), p('2. Clic destro, Condividi, AirDrop, e scegli il tuo iPhone.'), p('3. Sull’iPhone salvali in File.'), p('4. In Quaderno tocca «Aggiungi», «Pacchetti AirDrop», e selezionali tutti.')),
        codeCard(), expect, p('Lascia aperta questa pagina finché l’iPhone non ha confermato.', 'mute'), btn('Ho finito', quit, 'main'));
    };
    return all();
  }
  const one = async k => {       // iPhone: uno alla volta, per non occupare troppo spazio
    let f; try { f = await build(k); } catch (e) { return fail(e, () => one(k)); }
    if (owed) return lock();
    const next = async () => { await call('packClean'); return k + 1 < N ? one(k + 1) : end(); };
    show(el('h1', {}, `Pacchetto ${k + 1} di ${N}`), warn(), p(`${files(items.length)} in tutto, ${gb(total)}.`, 'mute'), btn('Manda con AirDrop', async () => {
      if (!navigator.canShare?.({ files: [f] })) download(f);
      else { hold = true; try { await navigator.share({ files: [f] }); } catch (e) { if (e.name !== 'AbortError') throw e; return; } finally { hold = false; if (document.hidden) lock(); } }
    }, 'main'), btn(k + 1 < N ? 'Arrivato: prepara il prossimo' : 'Arrivato: ho finito', next), codeCard(), btn('Annulla', quit));
  };
  const end = () => show(el('h1', {}, 'Pacchetti mandati'), warn(), expect, codeCard(), btn('Ho finito', quit, 'main'));
  return one(0);
}
function qrCanvas(text) { const q = qr(text); return q.querySelector('.qr'); }

/* --- ricezione --- */
async function setStatus(e) {
  const at = await call('arrived', [e.list.map(x => x[0])]), got = new Set(e.got), missing = new Set(), names = []; let n = 0, bytes = 0;
  e.list.forEach(([, name, size], i) => {
    if (at[i] < 0) { n++; bytes += size; return; }
    let lost = false; const a = Pack.partOf(e.cuts, i, Math.min(at[i], Math.max(0, Pack.blocks(size) - 1))), z = Pack.partOf(e.cuts, i, Math.max(0, Pack.blocks(size) - 1));
    for (let k = a; k <= z; k++) if (!got.has(k)) { missing.add(k + 1); lost = true; }
    if (!lost) names.push(name);
  });
  return { n, bytes, total: e.list.length, all: e.list.reduce((a, x) => a + x[2], 0), missing: [...missing].sort((a, b) => a - b), names };
}
function pickPacks() { const i = el('input', { type: 'file', multiple: true, id: 'packs', onchange: e => { hold = false; i.remove(); importPacks([...e.target.files]); }, oncancel: () => { hold = false; i.remove(); } }); document.body.append(i); hold = true; i.click(); }
async function importPacks(list, extra = []) {
  if (!list.length) return;
  const saved = await call('expect'), codes = [...new Set([...extra, ...saved.map(e => e.code)])], opened = [], bad = []; let closed = 0;
  for (const f of list) { try { const o = await Pack.open(f, codes); o ? opened.push(o) : closed++; } catch (e) { bad.push(e.message); } }
  if (closed) {
    const cam = await camera(), quit = () => { stopCam(cam); return home(); };
    return show(el('h1', {}, 'Codice dei pacchetti'), extra.length ? p(`Questo codice non apre ${closed === 1 ? 'un pacchetto' : nf.format(closed) + ' pacchetti'}.`, 'bad') : p('È scritto sul Mac o sull’iPhone che li ha preparati.'),
      scan(cam, 'Inquadralo, oppure scrivilo', async c => { const k = Pack.clean(c); stopCam(cam); importPacks(list, [k, ...extra]).catch(e => note(e.message)); }), btn('Annulla', quit));
  }
  const pc = progressCard('Importo, cifro e controllo'); show(pc.node, p('Tieni aperta questa schermata.', 'mute'));
  opened.sort((a, b) => a.info.set < b.info.set ? -1 : a.info.set > b.info.set ? 1 : a.info.part - b.info.part);
  let sets;
  try { sets = await working(() => takePacks(opened, saved, bad, pc.set)); }
  catch (e) { await home(); return note(e.message + '. Quello che è arrivato resta qui: importa di nuovo gli stessi pacchetti per continuare.'); }
  return packResult(sets, bad);
}
async function takePacks(opened, saved, bad, prog) {
  const sets = new Map(), total = opened.reduce((a, o) => a + o.file.size, 0); let done = 0;
  try {
  for (const o of opened) {
    const { set, list, cuts, albums, part } = o.info; let e = sets.get(set);
    if (!e) { e = saved.find(x => x.set === set) || { set, got: [] }; Object.assign(e, { list, cuts, albums, code: o.code }); sets.set(set, e); await call('expectSave', [e]); }
    let cur = null, clean = true, at = 0;
    try {
      for (;;) {
        const m = await o.next();
        if (m.t === 'file') { const b = await sink.begin({ key: m.key, name: m.name, size: m.size, type: m.type, mtime: m.mtime }); cur = { ...m, id: b.id, have: b.have }; at = m.from; }
        else if (m.t === 'dati') {
          at += 1; done += m.buf.byteLength; const i = at - 1;
          if (i === cur.have) { await sink.put(cur.id, i, m.buf); cur.have++; } else if (i > cur.have) clean = false;       // manca il pacchetto prima
          prog({ idx: list.findIndex(x => x[0] === cur.key), n: list.length, name: cur.name, bytes: Math.min(done, total), total });
        } else if (m.t === 'end') {
          if (cur.have < Pack.blocks(cur.size)) clean = false;
          else { const r = await sink.finish(cur.id, m.chain); if (r === 'conflict') bad.push(`«${cur.name}» c’era già, ma con un contenuto diverso: ho tenuto quello vecchio`), bad.conflict = true; else if (r !== 'ok') { clean = false; bad.push(`«${cur.name}»: il controllo finale non torna`); } }
        } else if (m.t === 'fine') break;
      }
    } catch (x) {
      if (x.name !== 'OperationError' && x.message !== 'incompleto' && x.name !== 'NotReadableError') throw x;
      clean = false; bad.push(`Il pacchetto ${part + 1} di ${cuts.length} è arrivato rovinato o incompleto: mandalo di nuovo`);
    }
    if (clean && !e.got.includes(part)) { e.got.push(part); await call('expectSave', [e]); }
  }
  return [...sets.values()];
  } finally { for (const e of sets.values()) for (const a of e.albums || []) await sink.album(a.name, a.keys, a.from).catch(() => { }); }
}
async function packResult(sets, bad = []) {
  const cards = []; let all = !bad.conflict && sets.length > 0;
  for (const e of sets) {
    const s = await setStatus(e), ok = s.n === s.total; all &&= ok;
    if (ok) await call('expectDrop', [e.set]);
    cards.push(el('div', { className: 'card' }, p(`${ok ? 'Arrivato tutto' : 'Arrivati finora'}: ${nf.format(s.n)} file su ${nf.format(s.total)}`, ok ? 'ok' : 'bad'), p(`${exact(s.bytes)} su ${exact(s.all)}`, 'mute'),
      s.missing.length ? p(`${s.missing.length === 1 ? 'Manca il pacchetto' : 'Mancano i pacchetti'} ${s.missing.map(x => nf.format(x)).join(', ')} di ${nf.format(e.cuts.length)}. Importa${s.missing.length === 1 ? 'lo' : 'li tutti insieme'}: se ${s.missing.length === 1 ? 'è' : 'qualcuno è'} già in File, basta selezionarlo di nuovo.`, 'bad') : null,
      s.names.length ? p(`File non arrivati perché non leggibili alla partenza, o eliminati qui: ${nf.format(s.names.length)}`, 'bad') : null, ...s.names.slice(0, 50).map(x => p(x)),
      ok ? null : btn('Non aspettare più questo invio', async () => { if (await sheet('Smettere di aspettare i file mancanti?', [{ t: 'Sì, smetti', v: 1, c: 'del' }], p('I file già arrivati restano.', 'mute'))) { await call('expectDrop', [e.set]); await home(); } })));
  }
  show(el('h1', {}, all ? 'Completo' : 'NON completo'), ...(all ? [] : bad.map(x => p(x, 'bad'))), ...cards,
    all ? p('Ogni file è stato riletto dall’iPhone e confrontato con l’originale. Ora puoi eliminare i pacchetti da File e da dove li hai creati.') : btn('Importa altri pacchetti', pickPacks, 'main'), btn('Continua', home, all ? 'main' : ''));
}
