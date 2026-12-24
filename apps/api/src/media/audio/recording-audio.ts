import { Logger } from '@nestjs/common';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { config } from '../../config.js';

const logger = new Logger('Audio');
/** Trabalhos ao mesmo tempo. O resto da máquina fica para o atendimento. */
const PARALLEL = availableParallelism() > 4 ? 2 : 1;
/** Esperou demais na fila ou demorou demais: guarda como veio, sem comprimir. Nunca se perde gravação por isto. */
const WAIT_MS = 45_000;
const RUN_MS = 45_000;

let running = 0;
const waiting: (() => void)[] = [];

async function slot(): Promise<boolean> {
  if (running < PARALLEL) { running++; return true; }
  return new Promise((ok) => {
    const go = () => { clearTimeout(late); ok(true); };
    const late = setTimeout(() => { const i = waiting.indexOf(go); if (i >= 0) waiting.splice(i, 1); ok(false); }, WAIT_MS);
    waiting.push(go);
  });
}
/** Passa a vaga direto para o próximo da fila. */
function free() {
  const next = waiting.shift();
  if (next) next(); else running--;
}

/** Trocado de tempos em tempos e quando fica parado: devolve a memória que juntou. */
const USES = 200;
const IDLE_MS = 5 * 60_000;
type Reply = { out?: Uint8Array | null; error?: string };
interface Helper { worker: Worker; uses: number; idle?: NodeJS.Timeout; answer?: (r: Reply | Error) => void }
const ready: Helper[] = [];

function start(): Helper {
  const h: Helper = { worker: new Worker(new URL('./opus-worker.js', import.meta.url)), uses: 0 };
  const broken = (e: Error) => { drop(h); h.answer?.(e); };
  h.worker.on('message', (r: Reply) => h.answer?.(r));
  h.worker.on('error', broken);
  h.worker.on('exit', (code) => broken(new Error(`parou com ${code}`)));
  return h;
}
function drop(h: Helper) {
  const i = ready.indexOf(h);
  if (i >= 0) ready.splice(i, 1);
  clearTimeout(h.idle);
  void h.worker.terminate();
}

function run(op: 'compress' | 'open', file: Buffer): Promise<Buffer | null> {
  return new Promise((ok, fail) => {
    const h = ready.pop() ?? start();
    clearTimeout(h.idle);
    h.worker.ref();
    const late = setTimeout(() => h.answer?.(new Error('demorou demais')), RUN_MS);
    h.answer = (r) => {
      h.answer = undefined;
      clearTimeout(late);
      if (r instanceof Error) { drop(h); return fail(r); }
      if (++h.uses >= USES) drop(h);
      else {
        h.worker.unref();
        h.idle = setTimeout(() => drop(h), IDLE_MS).unref();
        ready.push(h);
      }
      if (r.error !== undefined) fail(new Error(r.error));
      else ok(r.out ? Buffer.from(r.out.buffer, r.out.byteOffset, r.out.byteLength) : null);
    };
    h.worker.postMessage({ op, file });
  });
}

export interface RecordingFile { buffer: Buffer; mimeType: string; ext: string }

/**
 * Prepara a gravação para guardar: comprime em Opus (cerca de um oitavo do tamanho). Se algo não sair como esperado,
 * devolve o WAV original. RECORDING_FORMAT=wav desliga.
 */
export async function compactRecording(wav: Buffer): Promise<RecordingFile> {
  const original = { buffer: wav, mimeType: 'audio/wav', ext: 'wav' };
  if (config.voice.recordingFormat === 'wav') return original;
  if (!(await slot())) { logger.warn('Muitas gravações para compactar ao mesmo tempo: esta fica em WAV'); return original; }
  try {
    const small = await run('compress', wav);
    return small && small.length < wav.length ? { buffer: small, mimeType: 'audio/ogg', ext: 'ogg' } : original;
  } catch (err) {
    logger.warn(`Gravação guardada em WAV, sem compactar: ${(err as Error).message}`);
    return original;
  } finally {
    free();
  }
}

/** Abre um áudio compactado em WAV, para o servidor de transcrição que só lê WAV. null = não deu. */
export async function decodeOpus(file: Buffer): Promise<Buffer | null> {
  if (!(await slot())) return null;
  try { return await run('open', file); } catch (err) {
    logger.warn(`Áudio não pôde ser aberto para transcrever: ${(err as Error).message}`);
    return null;
  } finally { free(); }
}
