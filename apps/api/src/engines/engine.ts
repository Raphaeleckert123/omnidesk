// Um motor visto por dentro. Com gerente (manager.ts): recebe as conexões que o gerente aceitou, conta quanto está
// ocupado e sai sem derrubar ninguém quando é dispensado. Sozinho: só mede, para avisar quando o servidor não dá conta.
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import type { Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { RedisIoAdapter } from '../realtime/redis-io.adapter.js';
import { AriClient } from '../voice/ari.client.js';
import { machineMeter, usableCores } from './measure.js';
import { ScalePolicy } from './policy.js';
import { SHORTAGE_TEXT, type EnginesState, type FromEngine, type ToEngine } from './protocol.js';

const TICK_MS = Number(process.env.ENGINE_TICK_MS || 5_000);
/** Tempo para as telas saírem aos poucos (todas de uma vez seria um pico nos outros motores). */
const LEAVE_MS = Number(process.env.ENGINE_LEAVE_MS || 20_000);
/** Espera pelos pedidos em andamento antes de sair assim mesmo. */
const FINISH_MS = 30_000;
/** A conexão do proxy é trocada de tempos em tempos: sem isso, um motor novo nunca receberia parte do movimento. */
const REQUESTS_PER_CONNECTION = 1_000;

/** Este processo foi ligado pelo gerente? */
export const managed = !!process.env.OMNI_ENGINE && !!process.send;

let state: EnginesState | null = null;
export const enginesState = () => state;

let draining = false, running = 0;
/** Antes de qualquer rota: conta os pedidos em andamento e, na saída, pede ao proxy para não reusar a conexão. */
export function trackRequests(_req: Request, res: Response, next: NextFunction) {
  running++;
  res.once('close', () => { running--; });
  if (draining) res.setHeader('Connection', 'close');
  next();
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = new Logger('Motores');

/** Quanto do tempo, desde a última chamada, este motor passou trabalhando (0 a 1). */
function loadMeter() {
  let before = performance.eventLoopUtilization();
  return () => {
    const now = performance.eventLoopUtilization(), { utilization } = performance.eventLoopUtilization(now, before);
    before = now;
    return utilization;
  };
}

export function startEngine(app: NestExpressApplication, realtime: RedisIoAdapter) {
  if (managed) joinManager(app, realtime);
  else watchAlone(app.get(AriClient), realtime);
}

function joinManager(app: NestExpressApplication, realtime: RedisIoAdapter) {
  const http = app.getHttpServer() as HttpServer, ari = app.get(AriClient), load = loadMeter();
  http.maxRequestsPerSocket = REQUESTS_PER_CONNECTION;
  let connections = 0;
  const send = (m: FromEngine) => { if (process.connected) process.send!(m); };
  setInterval(() => send({ t: 'load', load: load(), leader: ari.isLeader, screens: realtime.clients().length, connections }), TICK_MS).unref();

  /** Fecha a conexão por baixo: para o navegador é uma queda de rede, e ele reconecta sozinho. */
  const release = async (share: number) => {
    const all = realtime.clients(), out = all.slice(0, Math.ceil(all.length * share));
    const batch = Math.max(1, Math.ceil(out.length / 40));
    for (let i = 0; i < out.length; i += batch) {
      for (const c of out.slice(i, i + batch)) c.close();
      await wait(LEAVE_MS / 40);
    }
  };

  const leave = async () => {
    draining = true;
    await release(1);
    http.closeIdleConnections();
    for (let t = 0; running > 0 && t < FINISH_MS; t += 100) await wait(100);
    await app.close();
    process.exit(0);
  };

  process.on('message', (m: ToEngine, socket?: Socket) => {
    if (m.t === 'conn') {
      if (!socket) return; // quem conectou já desistiu
      connections++;
      socket.once('close', () => { connections--; });
      http.emit('connection', socket);
      socket.resume();
    } else if (m.t === 'state') state = m.state;
    else if (m.t === 'note') log[m.warn ? 'warn' : 'log'](m.text);
    else if (m.t === 'shed') void release(m.share);
    else if (m.t === 'drain' && !draining) void leave();
  });
  // O gerente morreu sem avisar: sem ele não chega mais nada aqui.
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  send({ t: 'ready' });
}

function watchAlone(ari: AriClient, realtime: RedisIoAdapter) {
  const load = loadMeter(), machine = machineMeter(), policy = new ScalePolicy(1, 1), since = Date.now(), cores = usableCores();
  let lastShortage: EnginesState['lastShortage'] = null;
  setInterval(() => {
    const at = Date.now(), me = { id: 1, load: load(), leader: ari.isLeader }, cpu = machine(), before = policy.shortage;
    policy.push(at, [me], cpu);
    if (policy.shortage) lastShortage = { at, reason: policy.shortage };
    if (policy.shortage && !before) log.warn(SHORTAGE_TEXT[policy.shortage]);
    state = {
      automatic: false, min: 1, max: 1, cores, cpu, shortage: policy.shortage, lastShortage, changes: [],
      engines: [{ ...me, screens: realtime.clients().length, status: 'on', since }],
    };
  }, TICK_MS).unref();
}
