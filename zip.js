'use strict';
/* Apre gli zip dentro il quaderno: legge lo zip cifrato a pezzi, scompatta in memoria poco per volta e ricifra.
   Niente passa in chiaro dal disco. Ogni file e' confrontato con il CRC-32 scritto nello zip e poi riletto. */
const Zip = (() => {
  const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = (c, b) => { for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8); return c; };
  const broken = () => new Error('Lo zip è rovinato o incompleto');
  function reader(f) {
    let at = -1, cur = null;
    return async (pos, len) => {
      if (pos < 0 || len < 0 || pos + len > f.size) throw broken();
      const out = new Uint8Array(len);
      for (let n = 0; n < len;) {
        const i = Math.floor((pos + n) / Link.CH); if (i !== at) { cur = new Uint8Array(await call('readChunk', [f.id, i])); at = i; }
        const o = pos + n - i * Link.CH, part = cur.subarray(o, Math.min(cur.length, o + len - n)); out.set(part, n); n += part.length;
      }
      return out;
    };
  }
  const view = b => new DataView(b.buffer, b.byteOffset, b.length);
  const big = (v, o) => { const n = Number(v.getBigUint64(o, true)); if (!Number.isSafeInteger(n)) throw broken(); return n; };
  function nameOf(raw, utf8) { try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return new TextDecoder(utf8 ? 'utf-8' : 'windows-1252').decode(raw); } }
  const junk = n => n.endsWith('/') || /(^|\/)__MACOSX\//.test(n) || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/i.test(n);

  async function list(f) {
    const read = reader(f), tail = Math.min(f.size, 65557), base = f.size - tail, t = await read(base, tail), tv = view(t); let e = -1;
    for (let i = tail - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50 && i + 22 + tv.getUint16(i + 20, true) <= tail) { e = i; break; }
    if (e < 0) throw broken();
    let disk = tv.getUint16(e + 4, true), count = tv.getUint16(e + 10, true), size = tv.getUint32(e + 12, true), off = tv.getUint32(e + 16, true), end = base + e;
    if ((count === 0xffff || size === 0xffffffff || off === 0xffffffff || disk === 0xffff) && end >= 20) {
      const l = view(await read(end - 20, 20));
      if (l.getUint32(0, true) === 0x07064b50) {
        let p64 = big(l, 8), z = null; for (const at of [p64, end - 76]) { try { const x = view(await read(at, 56)); if (x.getUint32(0, true) === 0x06064b50) { z = x; p64 = at; break; } } catch { } }
        if (!z) throw broken(); disk = z.getUint32(16, true); count = big(z, 32); size = big(z, 40); off = big(z, 48); end = p64;
      }
    }
    if (disk) throw new Error('Questo zip è diviso in più pezzi: va riunito sul Mac prima di inviarlo');
    const shift = end - size - off; if (shift < 0 || size > 200e6) throw broken();
    const c = await read(off + shift, size), v = view(c), out = []; let skipped = 0, o = 0;
    for (let n = 0; n < count; n++) {
      if (o + 46 > c.length || v.getUint32(o, true) !== 0x02014b50) throw broken();
      const flags = v.getUint16(o + 8, true), nl = v.getUint16(o + 28, true), xl = v.getUint16(o + 30, true), cl = v.getUint16(o + 32, true); if (o + 46 + nl + xl > c.length) throw broken();
      const d = v.getUint16(o + 14, true), h = v.getUint16(o + 12, true);
      const it = { name: nameOf(c.subarray(o + 46, o + 46 + nl), flags & 2048).replace(/\\/g, '/').replace(/^\/+/, ''), locked: !!(flags & 1), method: v.getUint16(o + 10, true), crc: v.getUint32(o + 16, true), csize: v.getUint32(o + 20, true), size: v.getUint32(o + 24, true), at: v.getUint32(o + 42, true),
        mtime: new Date(1980 + (d >> 9), ((d >> 5) & 15) - 1, d & 31, h >> 11, (h >> 5) & 63, (h & 31) * 2).getTime() || 0 };
      for (let x = o + 46 + nl, z = x + xl; x + 4 <= z;) {
        const id = v.getUint16(x, true), len = v.getUint16(x + 2, true); let q = x + 4; if (q + len > z) break;
        if (id === 1) { const need = n => { if (q + n > x + 4 + len) throw broken(); }; if (it.size === 0xffffffff) { need(8); it.size = big(v, q); q += 8; } if (it.csize === 0xffffffff) { need(8); it.csize = big(v, q); q += 8; } if (it.at === 0xffffffff) { need(8); it.at = big(v, q); } }
        else if (id === 0x5455 && len >= 5 && v.getUint8(q) & 1) it.mtime = v.getInt32(q + 1, true) * 1000;
        x += 4 + len;
      }
      it.at += shift; o += 46 + nl + xl + cl;
      junk(it.name) ? skipped++ : out.push(it);
    }
    return { read, items: out, skipped };
  }
  /* restituisce i byte del file, a pezzi */
  async function* data(read, it) {
    const h = view(await read(it.at, 30)); if (h.getUint32(0, true) !== 0x04034b50) throw broken();
    const from = it.at + 30 + h.getUint16(26, true) + h.getUint16(28, true), STEP = it.method ? 65536 : Link.CH;
    if (!it.method) { if (it.csize !== it.size) throw broken(); for (let p = 0; p < it.csize; p += STEP) yield read(from + p, Math.min(STEP, it.csize - p)); return; }
    const ds = new DecompressionStream('deflate-raw'), w = ds.writable.getWriter(), r = ds.readable.getReader(); let stop = false, fail = null;
    const feed = (async () => { for (let p = 0; p < it.csize && !stop; p += STEP) await w.write(await read(from + p, Math.min(STEP, it.csize - p))); if (!stop) await w.close(); })().catch(e => { fail = e; w.abort(e).catch(() => { }); });
    try { for (;;) { const x = await r.read(); if (x.done) break; yield x.value; } await feed; if (fail) throw fail; }
    catch (e) { await feed; throw fail && /Blocco|chiuso/.test(fail.message) ? fail : broken(); }
    finally { stop = true; r.cancel().catch(() => { }); }
  }
  /* una voce dello zip -> un file del quaderno */
  async function save(read, it, item, prog) {
    const b = await sink.begin(item); if (b.done) return prog(it.size);
    try {
      let c = 0xffffffff, chain = new Uint8Array(32), buf = new Uint8Array(Math.min(Link.CH, it.size)), n = 0, i = 0, total = 0;
      const flush = async () => { chain = await Link.step(chain, buf); if (i >= b.have) await sink.put(b.id, i, buf.buffer); i++; prog(n); total += n; n = 0; buf = new Uint8Array(Math.min(Link.CH, it.size - total)); };
      for await (const part of data(read, it)) {
        c = crc(c, part);
        for (let o = 0; o < part.length;) { if (!buf.length) throw broken(); const k = Math.min(buf.length - n, part.length - o); buf.set(part.subarray(o, o + k), n); n += k; o += k; if (n === buf.length) await flush(); }
      }
      if (n || total !== it.size || (c ^ 0xffffffff) >>> 0 !== it.crc) throw new Error('il contenuto è rovinato nello zip');
      if (await sink.finish(b.id, Link.hex(chain)) !== 'ok') throw new Error('il controllo finale non torna');
    } catch (e) { if (!/Spazio/.test(e.message)) await call('del', [[b.id]]); throw e; }       // solo il pezzo incompleto appena creato
  }
  return { list, save };
})();
const isZip = f => ext(f) === 'zip';
const zipName = f => base(f).replace(/\.zip$/i, '') || 'Zip';

async function unzip(zips) {
  if (!('DecompressionStream' in window)) throw new Error('Per aprire gli zip serve un iOS più recente');
  const pc = progressCard(zips.length === 1 ? 'Estraggo lo zip' : `Estraggo ${nf.format(zips.length)} zip`), res = []; let stopErr = null, off = false;
  document.getElementById('viewer')?.dispatchEvent(new Event('chiudi'));
  show(pc.node, p('Tieni aperta questa schermata. I file estratti restano cifrati.', 'mute'), btn('Interrompi', () => { off = true; }));
  await working(async () => {
    const todo = [];
    for (const f of zips) { const r = { f, bad: [], n: 0, total: 0, skipped: 0, from: 'zip:' + f.key }; res.push(r); try { Object.assign(r, await Zip.list(f)); r.total = r.items.length; todo.push(r); } catch (e) { r.err = e.message; } }
    const total = todo.reduce((a, r) => a + r.items.reduce((b, x) => b + x.size, 0), 0), count = todo.reduce((a, r) => a + r.total, 0); let bytes = 0, idx = 0;
    for (const r of todo) {
      const keys = [], album = () => sink.album(zipName(r.f), keys, r.from);
      try {
        for (const it of r.items) {
          if (off) break;
          const name = zipName(r.f) + '/' + it.name, key = await hashKey(`zip|${r.f.key}|${it.name}|${it.size}|${it.crc}`); keys.push(key); const start = bytes;
          try {
            if (it.locked) throw new Error('è protetto da una password dello zip'); if (it.method !== 0 && it.method !== 8) throw new Error('usa una compressione che non so aprire');
            await Zip.save(r.read, it, { key, name, size: it.size, type: EXT[ext({ name })] || '', mtime: it.mtime }, n => { bytes += n; pc.set({ idx, n: count, name: it.name, bytes, total }); });
          } catch (e) { if (/Spazio/.test(e.message)) { stopErr = e.message; break; } r.bad.push(`${it.name}: ${e.message}`); }
          bytes = start + it.size; if (++idx % 20 === 1) await album();
        }
      } finally { await album().catch(() => { }); }
      const at = await call('arrived', [keys]); r.n = at.filter(x => x < 0).length; r.ok = r.n === r.total && !r.bad.length && r.total > 0;
      if (stopErr || off) break;
    }
  });
  const all = res.every(r => r.ok), good = res.filter(r => r.ok).map(r => r.f), freed = good.reduce((a, f) => a + f.size, 0);
  const done = async () => { if (!owed) { S.albums = await call('albums'); const a = res.length === 1 && S.albums.find(x => x.from === res[0].from); S.tab = 'alb'; S.album = a ? a.id : null; S.sel = null; } await home(); };
  const del = good.length ? btn(`Elimina ${good.length === 1 ? 'lo zip' : 'gli zip estratti'} (libera ${human(freed)})`, async () => { if (await sheet(good.length === 1 ? `Eliminare «${base(good[0])}»?` : `Eliminare ${nf.format(good.length)} zip?`, [{ t: 'Elimina per sempre', v: 1, c: 'del' }], p('I file estratti restano nel loro album.', 'mute'))) { await call('del', [good.map(f => f.id)]); await done(); } }, 'del') : null;
  show(el('h1', {}, all ? 'Completo' : 'NON completo'), stopErr ? p(stopErr + '. Libera spazio ed estrai di nuovo: riprende da dove era arrivato.', 'bad') : off ? p('Interrotto. Estraendo di nuovo riprende da dove era arrivato.', 'bad') : null,
    ...res.map(r => el('div', { className: 'card' }, p(base(r.f)), r.err ? p(r.err, 'bad') : !r.total ? p('Lo zip è vuoto.', 'bad') : p(`${r.ok ? 'Estratto tutto' : 'Estratti'}: ${nf.format(r.n)} file su ${nf.format(r.total)}`, r.ok ? 'ok' : 'bad'),
      r.skipped ? p(`Ignorate ${nf.format(r.skipped)} voci che sono cartelle o file di sistema.`, 'mute') : null, ...r.bad.slice(0, 50).map(x => p(x, 'bad')))),
    all ? p('Ogni file è stato confrontato con il controllo scritto nello zip e riletto. Lo zip è ancora qui: puoi eliminarlo quando vuoi.') : null, btn('Continua', done, 'main'), del);
}
