'use strict';
/* Collegamento diretto tra due dispositivi sulla stessa rete Wi-Fi.
   Nessun server: i dati per collegarsi passano solo dai due codici QR,
   che contengono anche l'impronta della chiave del canale cifrato (DTLS). */
const Link = (() => {
  const CH = 1048576, FR = 32768, WINDOW = 8;
  const pack = (sdp, role) => {
    const g = r => (r.exec(sdp) || [])[1];
    const cands = [...sdp.matchAll(/a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gi)].map(m => m[1] + '>' + m[2]).slice(0, 6);
    if (!cands.length) throw new Error('Nessuna rete locale trovata: attiva il Wi-Fi');
    return ['Q1', role, g(/a=ice-ufrag:(\S+)/), g(/a=ice-pwd:(\S+)/), g(/a=fingerprint:sha-256 (\S+)/i).replace(/:/g, ''), cands.join(',')].join(' ');
  };
  const unpack = (code, want) => {
    const p = code.trim().split(' ');
    if (p[0] !== 'Q1' || p.length !== 6) throw new Error('Codice non valido');
    if (p[1] !== want) throw new Error('Questo è l’altro codice: segui i passi sullo schermo');
    if (!/^[\w+/]+$/.test(p[2] + p[3]) || !/^[0-9a-f]{64}$/i.test(p[4]) || !/^[\w.:>,-]+$/.test(p[5])) throw new Error('Codice non valido');
    const c = p[5].split(',').map((x, i) => { const [a, port] = x.split('>'); return `a=candidate:${i + 1} 1 udp ${2122260223 - i} ${a} ${+port} typ host\r\n`; }).join('');
    return { type: want === 'O' ? 'offer' : 'answer', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=mid:0\r\n' +
      `a=ice-ufrag:${p[2]}\r\na=ice-pwd:${p[3]}\r\na=fingerprint:sha-256 ${p[4].toUpperCase().match(/../g).join(':')}\r\na=setup:${want === 'O' ? 'actpass' : 'active'}\r\na=sctp-port:5000\r\na=max-message-size:65536\r\n` + c };
  };
  const gathered = pc => new Promise(ok => {
    if (pc.iceGatheringState === 'complete') return ok();
    pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && ok());
    setTimeout(ok, 3000);
  });
  async function offer() {
    const pc = new RTCPeerConnection({ iceServers: [] }), dc = pc.createDataChannel('f', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer()); await gathered(pc);
    return { pc, dc: Promise.resolve(dc), code: pack(pc.localDescription.sdp, 'O'), accept: c => pc.setRemoteDescription(unpack(c, 'A')) };
  }
  async function answer(code) {
    const pc = new RTCPeerConnection({ iceServers: [] }), dc = new Promise(ok => pc.ondatachannel = e => ok(e.channel));
    await pc.setRemoteDescription(unpack(code, 'O'));
    await pc.setLocalDescription(await pc.createAnswer()); await gathered(pc);
    return { pc, dc, code: pack(pc.localDescription.sdp, 'A') };
  }

  /* canale: messaggi JSON in coda + blocchi binari; ogni attesa fallisce se il collegamento cade */
  function wire(pc, dc) {
    dc.binaryType = 'arraybuffer';
    let dead = null; const waiters = new Set(), inbox = [];
    const die = why => { if (dead) return; dead = new Error(why); for (const w of waiters) w(); try { pc.close(); } catch { } };
    const LOST = 'Collegamento interrotto';
    dc.addEventListener('close', () => die(LOST)); dc.addEventListener('error', () => die(LOST));
    let tm; pc.addEventListener('connectionstatechange', () => {
      clearTimeout(tm);
      if (pc.connectionState === 'failed') die(LOST);
      if (pc.connectionState === 'disconnected') tm = setTimeout(() => die(LOST), 8000);
    });
    dc.addEventListener('message', e => { inbox.push(e.data); for (const w of waiters) w(); });
    const until = async test => { for (;;) { const v = test(); if (v !== undefined) return v; if (dead) throw dead; await new Promise(ok => { const f = () => { waiters.delete(f); ok(); }; waiters.add(f); }); } };
    dc.bufferedAmountLowThreshold = 262144;
    dc.addEventListener('bufferedamountlow', () => { for (const w of waiters) w(); });
    const send = d => { if (dead) throw dead; dc.send(d); };
    return {
      die, json: o => send(JSON.stringify(o)), recv: () => until(() => inbox.shift()),
      poll: () => inbox.shift(),
      async bin(h, data) { await until(() => dc.bufferedAmount < 1048576 ? true : undefined); const f = new Uint8Array(12 + data.length), v = new DataView(f.buffer); h.forEach((x, i) => v.setUint32(i * 4, x)); f.set(data, 12); send(f); },
      // i messaggi piccoli non fanno scattare 'bufferedamountlow': si guarda a intervalli
      async drain() { while (dc.bufferedAmount && !dead) await new Promise(r => setTimeout(r, 20)); },
    };
  }
  const opened = (pc, dc) => new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error('I due dispositivi non si trovano: controlla che siano sullo stesso Wi-Fi')), 40000);
    const f = () => { clearTimeout(t); ok(); };
    dc.readyState === 'open' ? f() : dc.addEventListener('open', f);
    pc.addEventListener('connectionstatechange', () => pc.connectionState === 'failed' && (clearTimeout(t), no(new Error('I due dispositivi non si trovano: controlla che siano sullo stesso Wi-Fi'))));
  });
  async function step(c, data) {
    const j = new Uint8Array(64); j.set(c); j.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 32);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', j));
  }
  const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

  /* items: [{key,name,size,type,mtime,read(i)}] -> risultato {sent, failed:[{name,why}]} */
  async function sendAll(w, items, prog, albums = []) {
    const sentKey = new Map();
    const total = items.reduce((a, x) => a + x.size, 0), failed = [];
    let base = 0, okN = 0;
    w.json({ t: 'hello', n: items.length, total });
    const tell = async pick => { for (const a of albums) { const ks = pick(a); for (let i = 0; i === 0 || i < ks.length; i += 400) { w.json({ t: 'album', name: a.name, from: a.from, keys: ks.slice(i, i + 400) }); await w.drain(); } } };
    await tell(a => a.keys);       // subito, cosi' anche un invio interrotto resta nel suo album
    const next = async () => { const m = JSON.parse(await w.recv()); if (m.t === 'err') throw new Error('Altro dispositivo: ' + m.why); return m; };
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx]; let key = it.key, tries = 0, done = false, why = '';
      while (!done && tries++ < 3) {
        w.json({ t: 'file', idx, key, name: it.name, size: it.size, type: it.type, mtime: it.mtime });
        const h = await next(); if (h.t !== 'have') throw new Error('Risposta inattesa');
        let c = new Uint8Array(32), inFlight = 0, n = Math.ceil(it.size / CH);
        const ack = m => { if (m.t !== 'ack') throw new Error('Risposta inattesa'); inFlight--; };
        try {
          for (let i = 0; i < n; i++) {
            let buf;
            try { buf = await it.read(i); } catch (e) { e.source = true; throw e; }
            if (buf.byteLength !== Math.min(CH, it.size - i * CH)) throw Object.assign(new Error('il file è cambiato'), { source: true });
            c = await step(c, buf);
            if (i >= h.have) {
              const u = new Uint8Array(buf);
              for (let o = 0; o < u.length; o += FR) await w.bin([idx, i, o], u.subarray(o, o + FR));
              inFlight++;
              while (inFlight >= WINDOW) ack(await next());
            }
            prog({ idx, n: items.length, name: it.name, bytes: base + Math.min(it.size, (i + 1) * CH), total, resumed: h.have });
          }
          while (inFlight) ack(await next());
        } catch (e) {
          if (!e.source) throw e;
          while (inFlight) ack(await next());
          why = 'non leggibile: ' + e.message; w.json({ t: 'skip', idx }); break;
        }
        w.json({ t: 'end', idx, chain: hex(c) });
        const r = await next();
        if (r.t === 'ok') { done = true; sentKey.set(it.key, key); }
        else if (r.t === 'conflict') key += '#';
        else why = 'il controllo finale non torna';
      }
      done ? okN++ : failed.push({ name: it.name, why });
      base += it.size;
    }
    await tell(a => a.keys.map(k => sentKey.get(k)).filter(Boolean));
    w.json({ t: 'bye', ok: okN });
    const f = await next();
    if (f.t !== 'final') throw new Error('Risposta inattesa');
    return { sent: f.ok, n: items.length, total, failed: f.ok === okN ? failed : [...failed, { name: 'Conteggio', why: 'i due dispositivi non concordano' }] };
  }
  /* sink: begin(item) put(id,i,buf) finish(id,chain) */
  async function receiveAll(w, sink, prog) {
    const albs = new Map(), file = async () => { for (const a of albs.values()) await sink.album(a.name, [...a.keys], a.from); };
    let hello, cur = null, okN = 0, base = 0, part = null, got = 0;
    try {
      for (;;) {
        const d = await w.recv();
        if (typeof d !== 'string') {
          const v = new DataView(d), i = v.getUint32(4), o = v.getUint32(8), data = new Uint8Array(d, 12);
          if (!cur || v.getUint32(0) !== cur.idx) throw new Error('Blocco inatteso');
          if (o === 0) { part = new Uint8Array(Math.min(CH, cur.size - i * CH)); got = 0; }
          part.set(data, o); got += data.length;
          if (got === part.length) {
            await sink.put(cur.id, i, part.buffer); part = null; w.json({ t: 'ack' });
            prog({ idx: cur.idx, n: hello.n, name: cur.name, bytes: base + Math.min(cur.size, (i + 1) * CH), total: hello.total });
          }
          continue;
        }
        const m = JSON.parse(d);
        if (m.t === 'hello') hello = m;
        else if (m.t === 'file') {
          if (!Number.isSafeInteger(m.size) || m.size < 0) throw new Error('Dimensione non valida');
          const b = await sink.begin({ key: String(m.key), name: String(m.name), size: m.size, type: String(m.type || ''), mtime: +m.mtime || 0 });
          cur = { ...m, id: b.id }; w.json({ t: 'have', have: b.have });
        } else if (m.t === 'end') {
          const r = await sink.finish(cur.id, m.chain);
          if (r === 'ok') { okN++; if (okN % 20 === 1) await file(); base += cur.size; prog({ idx: cur.idx, n: hello.n, name: cur.name, bytes: base, total: hello.total }); }
          w.json({ t: r });
        } else if (m.t === 'skip') base += cur.size;
        else if (m.t === 'album') { if (typeof m.name === 'string' && Array.isArray(m.keys)) { const id = m.from || m.name, a = albs.get(id) || { name: m.name, from: typeof m.from === 'string' ? m.from : null, keys: new Set() }; m.keys.forEach(k => a.keys.add(k)); albs.set(id, a); } }
        else if (m.t === 'bye') { await file(); w.json({ t: 'final', ok: okN }); await w.drain(); return { sent: okN, n: hello.n, total: hello.total }; }
      }
    } catch (e) { await file().catch(() => { }); try { w.json({ t: 'err', why: e.message }); await w.drain(); } catch { } throw e; }
  }
  return { offer, answer, wire, opened, sendAll, receiveAll, CH, step, hex };
})();
