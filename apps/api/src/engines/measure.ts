// Medidas do servidor usadas pelo gerente e pelo motor que roda sozinho.
import { readFileSync } from 'node:fs';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';

/** Núcleos que este contêiner pode usar (o limite do Docker não aparece na conta do sistema). */
export function usableCores(): number {
  const seen = availableParallelism();
  try {
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(' ');
    if (quota !== 'max') return Math.max(1, Math.min(seen, Math.floor(Number(quota) / Number(period))));
  } catch { /* sem limite */ }
  return seen;
}

export function memoryMb(): number {
  const cap = process.constrainedMemory();
  return Math.floor((cap > 0 && cap < totalmem() ? cap : totalmem()) / 1_048_576);
}

/** O que ainda dá para usar: a memória "livre" do sistema não conta o que o cache de disco devolve na hora. */
export function freeMemoryMb(): number {
  try {
    const kb = /MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1];
    if (kb) return Number(kb) / 1024;
  } catch { /* fora do Linux */ }
  return freemem() / 1_048_576;
}

/** Uso do processador do servidor inteiro (0 a 1) desde a última chamada. */
export function machineMeter(): () => number {
  const read = () => {
    let used = 0, all = 0;
    for (const { times: t } of cpus()) { const busy = t.user + t.nice + t.sys + t.irq; used += busy; all += busy + t.idle; }
    return { used, all };
  };
  let before = read();
  return () => {
    const now = read(), all = now.all - before.all, used = now.used - before.used;
    before = now;
    return all > 0 ? used / all : 0;
  };
}
