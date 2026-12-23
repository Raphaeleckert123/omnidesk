import { parentPort, workerData } from 'node:worker_threads';
import { opusToWav, wavToOpus } from './opus-codec.js';

/** Roda fora do processo principal: comprimir uma ligação de uma hora não atrasa nenhuma tela nem ligação. */
const { op, file } = workerData as { op: 'compress' | 'open'; file: Uint8Array };
const input = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
const out = op === 'compress' ? wavToOpus(input) : opusToWav(input);
parentPort!.postMessage(out && new Uint8Array(out));
