import { setPriority } from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';
import { opusToWav, wavToOpus } from './opus-codec.js';

/** Roda fora do processo principal: comprimir uma ligação de uma hora não atrasa nenhuma tela nem ligação. */
// No Linux, vale só para esta thread: com o servidor cheio, quem atende passa na frente.
try { setPriority(0, 19); } catch { /* sistema que não deixa: segue na prioridade normal */ }
const { op, file } = workerData as { op: 'compress' | 'open'; file: Uint8Array };
const input = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
const out = op === 'compress' ? wavToOpus(input) : opusToWav(input);
parentPort!.postMessage(out && new Uint8Array(out));
