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

function run(op: 'compress' | 'open', file: Buffer): Promise<Buffer | null> {
  return new Promise((ok, fail) => {
    const w = new Worker(new URL('./opus-worker.js', import.meta.url), { workerData: { op, file } });
    const late = setTimeout(() => { void w.terminate(); fail(new Error('demorou demais')); }, RUN_MS);
    w.once('message', (m: Uint8Array | null) => { clearTimeout(late); ok(m && Buffer.from(m.buffer, m.byteOffset, m.byteLength)); });
    w.once('error', (e) => { clearTimeout(late); fail(e); });
    w.once('exit', (code) => { clearTimeout(late); fail(new Error(`parou com ${code}`)); });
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
