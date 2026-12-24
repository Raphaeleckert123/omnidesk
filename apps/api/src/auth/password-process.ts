import * as argon2 from 'argon2';
import { readdirSync } from 'node:fs';
import { setPriority } from 'node:os';

/** Processo que só confere senhas, com prioridade menor que a do atendimento (ver password.ts). */
const NICE = 10;
let threads = ['0'];
try { threads = readdirSync('/proc/self/task'); } catch { /* fora do Linux: só o processo */ }
for (const t of threads) try { setPriority(Number(t), NICE); } catch { /* sistema que não deixa: segue na prioridade normal */ }

process.on('message', (m: { id: number; hash: string; password: string }) => {
  void argon2.verify(m.hash, m.password).then((ok) => ({ id: m.id, ok }), () => ({ id: m.id, failed: true })).then((r) => { if (process.connected) process.send!(r); });
});
process.once('disconnect', () => process.exit(0));
