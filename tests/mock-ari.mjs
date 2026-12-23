// Asterisk falso para os testes do PABX: responde à ARI (REST + WebSocket de eventos) como o Asterisk 22,
// e tem rotas /control/* para o teste fazer o papel da operadora (ligar, teclar, desligar) e dos atendentes
// (registrar o ramal, atender, não atender, recusar). O comportamento foi conferido com um Asterisk de verdade.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';

// WAV PCM 8 kHz mono de 0,1 s: o "arquivo" das gravações.
const WAV = (() => {
  const data = Buffer.alloc(1600);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
})();

export function startMockAri({ port = 4020, password }) {
  const auth = `Basic ${Buffer.from(`omnidesk:${password}`).toString('base64')}`;
  const sockets = new Set();
  const watchers = new Set(); // aplicação que só ouve o registro dos aparelhos
  const st = {
    channels: new Map(), bridges: new Map(), playbacks: new Map(), recordings: new Map(), stored: new Map(),
    agents: new Map(), // endpoint -> { registered, mode, delayMs, talkMs }
    originates: [], snoops: [], dials: [], customer: {}, reloads: 0, plays: [], answered: new Set(), mutes: [], mohs: [], rings: 0, unauthorized: 0,
    addrs: {}, // endpoint -> endereço de onde o aparelho fala (CHANNEL(pjsip,remote_addr))
    hangups: {}, // canal -> motivo pedido pela central ao desligar
    watch: { filter: null, sources: [] },
    playMs: 30, longPlayMs: 60_000, seq: 0, modules: [], variables: [],
    // Estatística de RTP devolvida para qualquer canal (tempos em segundos, como no Asterisk).
    rtp: { rtt: 0.04, rxjitter: 0.003, txjitter: 0.002, rxploss: 5, rxcount: 995, txploss: 0, txcount: 1000 },
  };
  const emit = (e) => {
    const msg = JSON.stringify({ application: 'omnidesk', timestamp: new Date().toISOString(), ...e });
    for (const ws of sockets) ws.send(msg);
  };
  const chanJson = (c) => ({ id: c.id, name: c.name, state: c.state, caller: c.caller, dialplan: c.dialplan });

  function destroy(id, cause = 16, causeTxt = 'Normal Clearing') {
    const c = st.channels.get(id);
    if (!c) return false;
    st.channels.delete(id);
    if (c.timer) clearTimeout(c.timer);
    if (c.bridge) st.bridges.get(c.bridge)?.channels.delete(id);
    for (const [pid, p] of st.playbacks) if (p.chan === id) { clearTimeout(p.timer); st.playbacks.delete(pid); }
    if (c.inStasis) emit({ type: 'StasisEnd', channel: chanJson(c) });
    emit({ type: 'ChannelDestroyed', cause, cause_txt: causeTxt, channel: chanJson(c) });
    // Gravação de um canal termina quando ele cai (como no Asterisk).
    for (const rec of [...st.recordings.values()]) if (rec.chan === id) finishRecording(rec);
    // O canal espião morre junto com o canal espionado.
    for (const [sid, s] of [...st.channels]) if (s.snoopOf === id) destroy(sid, cause, causeTxt);
    return true;
  }

  function finishRecording(rec) {
    if (!st.recordings.has(rec.name)) return;
    st.recordings.delete(rec.name);
    const duration = Math.max(1, Math.round((Date.now() - rec.started) / 1000));
    st.stored.set(rec.name, WAV);
    // No Asterisk real o aviso de "gravação pronta" às vezes se perde.
    if (st.noRecordingEvent) return;
    emit({ type: 'RecordingFinished', recording: { name: rec.name, format: 'wav', state: 'done', duration, target_uri: `bridge:${rec.bridge}` } });
  }

  /** O Asterisk liga para o ramal do atendente (originate). */
  function originate(id, q, variables) {
    const endpoint = q.get('endpoint') ?? '';
    const out = /^PJSIP\/([0-9+]{3,30})@(t_[0-9a-f]{32})$/.exec(endpoint);
    if (out) return originateCustomer(id, q, out[1], out[2], variables);
    const name = /^PJSIP\/([ad]_[0-9a-f]{32})$/.exec(endpoint)?.[1];
    const a = name ? st.agents.get(name) : null;
    if (!a?.registered) return { status: 500, body: { error: 'Allocation failed' } };
    const args = (q.get('appArgs') ?? '').split(',');
    const c = { id, name: `PJSIP/${name}-${(++st.seq).toString(16).padStart(8, '0')}`, state: 'Down', kind: 'a', endpoint: name,
      caller: { name: '', number: '' }, dialplan: { context: 'omnidesk-agentes', exten: 's', priority: 1 }, inStasis: false };
    st.channels.set(id, c);
    st.originates.push({ id, endpoint: name, callId: args[1], at: Date.now(), timeout: Number(q.get('timeout') ?? 30) });
    const mode = a.mode ?? 'answer';
    if (mode === 'answer') {
      c.timer = setTimeout(() => {
        c.state = 'Up';
        c.inStasis = true;
        st.answered.add(id);
        emit({ type: 'StasisStart', args, channel: chanJson(c) });
        if (a.talkMs) c.timer = setTimeout(() => destroy(id, 16, 'Normal Clearing'), a.talkMs);
      }, a.delayMs ?? 20);
    } else if (mode === 'reject') {
      c.timer = setTimeout(() => destroy(id, 21, 'Call Rejected'), a.delayMs ?? 20);
    } else {
      // Não atende: o toque acaba no tempo pedido (encurtado no teste por noAnswerMs).
      c.timer = setTimeout(() => destroy(id, 19, 'No Answer'), a.noAnswerMs ?? Number(q.get('timeout') ?? 30) * 1000);
    }
    return { status: 200, body: chanJson(c) };
  }

  /** Ligação de saída: o Asterisk liga para o cliente pelo tronco. Comportamento do "cliente" em st.customer. */
  function originateCustomer(id, q, number, trunk, variables) {
    const cust = st.customer?.trunks?.[trunk] ?? st.customer ?? {}; // por tronco, quando o teste quer linhas diferentes
    const args = (q.get('appArgs') ?? '').split(',');
    st.dials.push({ id, number, trunk, callId: args[1], callerId: q.get('callerId'), variables, at: Date.now() });
    if (cust.mode === 'fail') return { status: 500, body: { error: 'Allocation failed' } };
    const c = { id, name: `PJSIP/${trunk}-${(++st.seq).toString(16).padStart(8, '0')}`, state: 'Down', kind: 'c',
      caller: { name: '', number }, dialplan: { context: 'omnidesk-saida', exten: number, priority: 1 }, inStasis: false };
    st.channels.set(id, c);
    const mode = cust.mode ?? 'answer';
    const after = cust.delayMs ?? 30;
    if (mode === 'answer') {
      c.timer = setTimeout(() => {
        c.state = 'Up';
        c.inStasis = true;
        st.answered.add(id);
        emit({ type: 'StasisStart', args, channel: chanJson(c) });
        if (cust.talkMs) c.timer = setTimeout(() => destroy(id, 16, 'Normal Clearing'), cust.talkMs);
      }, after);
    } else if (mode === 'busy') {
      c.timer = setTimeout(() => destroy(id, 17, 'User busy'), after);
    } else if (mode === 'congestion') {
      c.timer = setTimeout(() => destroy(id, 34, 'Circuit/channel congestion'), after);
    } else if (mode === 'invalid') {
      c.timer = setTimeout(() => destroy(id, 1, 'Unallocated (unassigned) number'), after);
    } else {
      c.timer = setTimeout(() => destroy(id, 19, 'No Answer'), cust.noAnswerMs ?? 200);
    }
    return { status: 200, body: chanJson(c) };
  }

  async function readBody(req) {
    let b = '';
    for await (const chunk of req) b += chunk;
    try { return b ? JSON.parse(b) : {}; } catch { return {}; }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const send = (status, body) => {
      if (Buffer.isBuffer(body)) { res.writeHead(status, { 'Content-Type': 'audio/wav' }); res.end(body); return; }
      if (body === undefined) { res.writeHead(status); res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
    };

    // ---------- controle do teste ----------
    if (p.startsWith('/control/')) {
      const b = req.method === 'POST' ? await readBody(req) : {};
      if (p === '/control/call') {
        const id = `${Date.now() / 1000}.${++st.seq}`;
        const c = { id, name: `PJSIP/${b.trunk}-${st.seq.toString(16).padStart(8, '0')}`, state: 'Ring', kind: 'c',
          caller: { name: b.name ?? '', number: b.from ?? '' }, dialplan: { context: 'omnidesk-entrada', exten: b.exten ?? 's', priority: 2 }, inStasis: true };
        st.channels.set(id, c);
        emit({ type: 'StasisStart', args: ['in'], channel: chanJson(c) });
        return send(200, { chan: id });
      }
      if (p === '/control/dial-extension') {
        // Ramal discou: o plano de discagem manda para a central (Stasis int,<número>; de 8 dígitos em diante, ext,<número>).
        const id = `${Date.now() / 1000}.${++st.seq}`;
        const c = { id, name: `PJSIP/${b.endpoint}-${st.seq.toString(16).padStart(8, '0')}`, state: 'Ring', kind: 'a', endpoint: b.endpoint,
          caller: { name: '', number: '' }, dialplan: { context: 'omnidesk-ramais', exten: b.exten, priority: 1 }, inStasis: true };
        st.channels.set(id, c);
        emit({ type: 'StasisStart', args: [b.exten.length >= 8 ? 'ext' : 'int', b.exten], channel: chanJson(c) });
        return send(200, { chan: id });
      }
      if (p === '/control/dtmf') { const c = st.channels.get(b.chan); if (c) emit({ type: 'ChannelDtmfReceived', digit: b.digit, channel: chanJson(c) }); return send(200, {}); }
      if (p === '/control/hangup') return send(200, { ok: destroy(b.chan, 16, 'Normal Clearing') });
      if (p === '/control/hangup-h') {
        // O Asterisk roda a extensão "h" depois de desligar: não pode virar chamada nova.
        emit({ type: 'StasisStart', args: ['in'], channel: { id: `h-${++st.seq}`, name: `PJSIP/${b.trunk}-h`, state: 'Up', caller: { number: '5511' }, dialplan: { exten: 'h' } } });
        return send(200, {});
      }
      if (p === '/control/contact') {
        // O aparelho registrou deste endereço: o Asterisk avisa quem assinou os endpoints.
        const msg = JSON.stringify({ type: 'ContactStatusChange', application: 'omnidesk-aparelhos', endpoint: { technology: 'PJSIP', resource: b.endpoint, state: 'online' },
          contact_info: { aor: b.endpoint, uri: `sip:${b.endpoint}@${b.ip}:5060`, contact_status: b.status ?? 'NonQualified', roundtrip_usec: '0' } });
        for (const ws of watchers) ws.send(msg);
        return send(200, { heard: watchers.size });
      }
      if (p === '/control/agent') { st.agents.set(b.endpoint, { ...(st.agents.get(b.endpoint) ?? {}), ...b }); return send(200, {}); }
      if (p === '/control/config') { Object.assign(st, b); return send(200, {}); }
      if (p === '/control/stored') { st.stored.set(b.name, WAV); return send(200, {}); } // gravação que "sobrou" no Asterisk
      if (p === '/control/drop-socket') { for (const ws of [...sockets, ...watchers]) ws.terminate(); return send(200, {}); }
      if (p === '/control/state') {
        return send(200, {
          channels: [...st.channels.values()].map((c) => ({ id: c.id, kind: c.kind, endpoint: c.endpoint, bridge: c.bridge ?? null, state: c.state })),
          bridges: [...st.bridges.entries()].map(([id, br]) => ({ id, type: br.type, channels: [...br.channels], recording: br.recording ?? null })),
          originates: st.originates, snoops: st.snoops, dials: st.dials, reloads: st.reloads, plays: st.plays, stored: [...st.stored.keys()], recordings: [...st.recordings.keys()],
          mutes: st.mutes, mohs: st.mohs, variables: st.variables, rings: st.rings, unauthorized: st.unauthorized, sockets: sockets.size, answered: [...st.answered], watch: st.watch, hangups: st.hangups,
        });
      }
      return send(404, {});
    }

    // ---------- métricas (registro dos troncos) ----------
    if (p === '/metrics') {
      if (req.headers.authorization !== auth) { st.unauthorized++; return send(401, { error: 'Authentication required' }); }
      if (typeof st.metrics !== 'string') return send(404, { message: 'not found' }); // sem o módulo no Asterisk
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(st.metrics);
      return;
    }

    // ---------- ARI ----------
    if (!p.startsWith('/ari/')) return send(404, { message: 'not found' });
    if (req.headers.authorization !== auth) { st.unauthorized++; return send(401, { error: 'Authentication required' }); }
    const q = url.searchParams;
    const m = req.method;
    const parts = p.slice(5).split('/');
    const [res0, id, sub, sub2] = parts;

    if (res0 === 'asterisk' && id === 'modules' && m === 'PUT') { st.reloads++; return send(204); }
    if (res0 === 'asterisk' && id === 'modules' && m === 'GET' && sub) {
      return st.modules.includes(sub) ? send(200, { name: sub, status: 'Running', use_count: 0, description: sub, support_level: 'core' }) : send(404, { message: 'Module could not be found in running modules' });
    }
    if (res0 === 'applications' && id === 'omnidesk-aparelhos') {
      if (!watchers.size) return send(404, { message: 'Application not found' });
      if (sub === 'eventFilter' && m === 'PUT') { st.watch.filter = await readBody(req); return send(200, { name: id }); }
      if (sub === 'subscription' && m === 'POST') { st.watch.sources.push(q.get('eventSource')); return send(200, { name: id }); }
    }
    if (res0 === 'endpoints' && id === 'PJSIP' && m === 'GET' && !sub) {
      return send(200, [...st.agents].map(([resource, a]) => ({ technology: 'PJSIP', resource, state: a.registered ? 'online' : 'offline', channel_ids: [] })));
    }
    if (res0 === 'endpoints' && id === 'PJSIP' && m === 'GET') {
      return send(200, { technology: 'PJSIP', resource: sub, state: st.agents.get(sub)?.registered ? 'online' : 'offline', channel_ids: [] });
    }
    if (res0 === 'channels') {
      if (m === 'POST' && !sub) {
        if (st.channels.has(id)) return send(409, { message: 'Channel with given unique ID already exists' });
        const r = originate(id, q, (await readBody(req)).variables ?? null);
        return send(r.status, r.body);
      }
      const c = st.channels.get(id);
      if (!c) return send(404, { message: 'Channel not found' });
      if (m === 'GET' && !sub) return send(200, chanJson(c));
      if (m === 'DELETE' && !sub) { st.hangups[id] = q.get('reason_code') ?? ''; destroy(id, Number(q.get('reason_code') ?? 16)); return send(204); }
      if (sub === 'rtp_statistics' && m === 'GET') return send(200, st.rtp);
      if (sub === 'record' && m === 'POST') {
        const name = q.get('name');
        st.recordings.set(name, { name, chan: id, started: Date.now() });
        return send(201, { name, format: 'wav', state: 'recording', target_uri: `channel:${id}` });
      }
      if (sub === 'snoop' && m === 'POST') {
        const sid = sub2 ?? randomUUID();
        const s = { id: sid, name: `Snoop/${id}-${(++st.seq).toString(16)}`, state: 'Up', kind: 'n', snoopOf: id,
          caller: { name: '', number: '' }, dialplan: { context: 'omnidesk', exten: 's', priority: 1 }, inStasis: false };
        st.channels.set(sid, s);
        st.snoops.push({ id: sid, of: id, spy: q.get('spy'), whisper: q.get('whisper') });
        setTimeout(() => {
          if (!st.channels.has(sid)) return;
          s.inStasis = true;
          emit({ type: 'StasisStart', args: (q.get('appArgs') ?? '').split(','), channel: chanJson(s) });
        }, 20);
        return send(200, chanJson(s));
      }
      if (sub === 'answer' && m === 'POST') { c.state = 'Up'; st.answered.add(id); return send(204); }
      if (sub === 'ring') { if (m === 'POST') st.rings++; return send(204); }
      if (sub === 'mute') { st.mutes.push({ chan: id, on: m === 'POST', direction: q.get('direction') }); return send(204); }
      if (sub === 'variable' && m === 'GET') {
        const ip = st.addrs[c.endpoint];
        return ip && q.get('variable') === 'CHANNEL(pjsip,remote_addr)' ? send(200, { value: `${ip}:5060` }) : send(404, { message: 'Provided variable was not found' });
      }
      if (sub === 'variable' && m === 'POST') { st.variables.push({ chan: id, variable: q.get('variable'), value: q.get('value') }); return send(204); }
      if (sub === 'moh') { st.mohs.push({ chan: id, on: m === 'POST' }); return send(204); }
      if (sub === 'play' && m === 'POST') {
        const pid = sub2 ?? randomUUID();
        const media = q.get('media') ?? '';
        st.plays.push({ chan: id, media, id: pid });
        // failPlay: final do nome de um áudio que o Asterisk não consegue tocar.
        const failed = !!st.failPlay && media.endsWith(st.failPlay);
        const ms = /\/espera$/.test(media) ? st.longPlayMs : /\/gravacao$/.test(media) ? st.noticeMs ?? st.playMs : st.playMs;
        const pb = { chan: id, timer: setTimeout(() => {
          st.playbacks.delete(pid);
          emit({ type: 'PlaybackFinished', playback: { id: pid, media_uri: media, target_uri: `channel:${id}`, state: failed ? 'failed' : 'done' } });
        }, ms) };
        st.playbacks.set(pid, pb);
        return send(201, { id: pid, media_uri: media, target_uri: `channel:${id}`, state: 'queued' });
      }
      return send(404, { message: 'unsupported' });
    }
    if (res0 === 'playbacks' && m === 'DELETE') {
      const pb = st.playbacks.get(id);
      if (!pb) return send(404, { message: 'Playback not found' });
      clearTimeout(pb.timer);
      st.playbacks.delete(id);
      emit({ type: 'PlaybackFinished', playback: { id, target_uri: `channel:${pb.chan}`, state: 'done' } });
      return send(204);
    }
    if (res0 === 'bridges') {
      if (m === 'POST' && !sub) {
        if (st.bridges.has(id)) return send(409, { message: `Bridge with id '${id}' already exists` });
        st.bridges.set(id, { channels: new Set(), type: q.get('type') });
        return send(200, { id, bridge_type: 'mixing', channels: [] });
      }
      const br = st.bridges.get(id);
      if (!br) return send(404, { message: 'Bridge not found' });
      if (sub === 'addChannel') {
        const ids = (q.get('channel') ?? '').split(',');
        if (ids.some((x) => !st.channels.has(x))) return send(400, { message: 'Channel not found' });
        for (const x of ids) { br.channels.add(x); st.channels.get(x).bridge = id; }
        return send(204);
      }
      if (sub === 'removeChannel') {
        const x = q.get('channel');
        br.channels.delete(x);
        const c = st.channels.get(x);
        if (c) c.bridge = null;
        return send(204);
      }
      if (sub === 'record' && m === 'POST') {
        const name = q.get('name');
        const rec = { name, bridge: id, started: Date.now() };
        st.recordings.set(name, rec);
        br.recording = name;
        return send(201, { name, format: 'wav', state: 'recording', target_uri: `bridge:${id}` });
      }
      if (sub === 'play' && m === 'POST') {
        const pid = sub2 ?? randomUUID();
        const media = q.get('media') ?? '';
        st.plays.push({ bridge: id, media, id: pid });
        return send(201, { id: pid, media_uri: media, target_uri: `bridge:${id}`, state: 'queued' });
      }
      if (m === 'DELETE' && !sub) {
        st.bridges.delete(id);
        for (const x of br.channels) { const c = st.channels.get(x); if (c) c.bridge = null; }
        if (br.recording) finishRecording(st.recordings.get(br.recording) ?? { name: '' });
        return send(204);
      }
      return send(404, {});
    }
    // Como no Asterisk, a lista de gravações guardadas inclui o arquivo que ainda está sendo gravado.
    if (res0 === 'recordings' && id === 'stored' && !sub && m === 'GET') return send(200, [...new Set([...st.stored.keys(), ...st.recordings.keys()])].map((name) => ({ name, format: 'wav' })));
    if (res0 === 'recordings' && id === 'live' && m === 'GET') return st.recordings.has(sub) ? send(200, { name: sub, format: 'wav', state: 'recording' }) : send(404, { message: 'Recording not found' });
    if (res0 === 'recordings' && id === 'stored') {
      const name = sub;
      if (!st.stored.has(name)) return send(404, { message: 'Recording not found' });
      if (!sub2 && m === 'GET') return send(200, { name, format: 'wav' });
      if (sub2 === 'file' && m === 'GET') return send(200, st.stored.get(name));
      if (m === 'DELETE') { st.stored.delete(name); return send(204); }
    }
    return send(404, { message: 'unsupported' });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ari/events' || url.searchParams.get('api_key') !== `omnidesk:${password}` || !['omnidesk', 'omnidesk-aparelhos'].includes(url.searchParams.get('app'))) {
      st.unauthorized++;
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const group = url.searchParams.get('app') === 'omnidesk' ? sockets : watchers;
      group.add(ws);
      ws.on('close', () => group.delete(ws));
    });
  });

  return new Promise((resolve) => server.listen(port, process.env.MOCK_ARI_HOST ?? '127.0.0.1', () => resolve({
    server, st,
    close: () => new Promise((r) => { for (const ws of [...sockets, ...watchers]) ws.terminate(); server.close(() => r()); }),
  })));
}

// Uso direto (CI): node mock-ari.mjs  → fica no ar até ser encerrado.
if (process.argv[1]?.endsWith('mock-ari.mjs')) {
  const password = process.env.ARI_PASSWORD;
  if (!password) { console.error('defina ARI_PASSWORD'); process.exit(1); }
  await startMockAri({ port: Number(process.env.MOCK_ARI_PORT ?? 4020), password });
  console.log('Asterisk falso (ARI) em http://127.0.0.1:4020');
}
