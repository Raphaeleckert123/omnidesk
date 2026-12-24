import { setPriority } from 'node:os';
import { parentPort } from 'node:worker_threads';
import { opusToWav, wavToOpus } from './opus-codec.js';

/**
 * Roda fora do processo principal: comprimir uma ligação de uma hora não atrasa nenhuma tela nem ligação. Fica pronto na
 * memória entre uma gravação e outra: carregar o codificador a cada uma gastava tanto processador quanto comprimir.
 */
// No Linux, vale só para esta thread: com o servidor cheio, quem atende passa na frente.
try { setPriority(0, 19); } catch { /* sistema que não deixa: segue na prioridade normal */ }

parentPort!.on('message', ({ op, file }: { op: 'compress' | 'open'; file: Uint8Array }) => {
  try {
    const input = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
    const out = op === 'compress' ? wavToOpus(input) : opusToWav(input);
    parentPort!.postMessage({ out: out && new Uint8Array(out) });
  } catch (err) {
    parentPort!.postMessage({ error: (err as Error).message });
  }
});
