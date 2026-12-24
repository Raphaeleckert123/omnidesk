// Quando ligar ou desligar um motor (instância da API). Só a regra: sem relógio, sem processo, sem rede, para dar para
// testar 30 minutos de movimento num instante. Quem mede e executa é o manager.ts.

export interface EngineSample {
  id: number;
  /** Ocupação do motor, de 0 a 1 (quanto do tempo ele passou trabalhando). */
  load: number;
  /** Recebe os eventos do Asterisk: comanda as ligações. */
  leader: boolean;
}

export type Shortage = 'max' | 'cpu' | 'memory';
export type Decision =
  /** Liga `count` de uma vez: um no crescimento normal, até o dobro quando todos chegam juntos. */
  | { do: 'up'; count: number }
  | { do: 'down'; id: number }
  /** O motor `id` está bem mais cheio que os outros: solta parte das telas, que reconectam nos mais folgados. */
  | { do: 'rebalance'; id: number };

export interface Rules {
  /** Média dos motores que pede mais um, mantida por `upMs`. */
  up: number; upMs: number;
  /** Motores quase travados de tão cheios (todo mundo entrando junto): dobra a quantidade já depois de `rushMs`. */
  rush: number; rushMs: number;
  /** Se com um motor a menos a ocupação ficaria até aqui por `downMs`, um deles sai. */
  down: number; downMs: number;
  /** Servidor inteiro ocupado: outro motor só dividiria o mesmo processador. */
  cpuFull: number;
  /** No máximo de motores, a partir daqui o servidor está pequeno. */
  full: number;
  /** Diferença entre o mais cheio e o mais folgado que vale a pena acertar, e a partir de que ocupação. */
  skew: number; hot: number; rebalanceMs: number;
}

export const RULES: Rules = {
  up: 0.7, upMs: 120_000, rush: 0.85, rushMs: 10_000, down: 0.45, downMs: 30 * 60_000, cpuFull: 0.9, full: 0.8, skew: 0.3, hot: 0.75, rebalanceMs: 10 * 60_000,
};

/** Memória (MB) reservada para banco, Asterisk e sistema, e a de cada motor. */
const RESERVED_MB = 2_048, ENGINE_MB = 400;
/** Cada motor abre até 10 conexões com o banco, que aceita 100. */
const HARD_MAX = 8;

/** Quantos motores este servidor aguenta: deixa núcleo para o banco e para o Asterisk. */
export function engineLimit(cores: number, memoryMb: number, configured?: number): number {
  if (configured && configured >= 1) return Math.min(HARD_MAX, Math.floor(configured));
  const byCpu = cores <= 4 ? cores - 1 : cores - 2;
  return Math.max(1, Math.min(HARD_MAX, byCpu, Math.floor((memoryMb - RESERVED_MB) / ENGINE_MB)));
}

/**
 * Quantos ficam sempre ligados, sem escolha no .env: a partir de 4 núcleos, metade do que cabe, e nunca menos de três. No
 * começo do turno todos entram juntos, e com menos que isso a fila do telefone chega a passar de 1 s. Parado, um motor usa
 * uns 100 MB e quase nada de processador.
 */
export const engineStart = (cores: number, max: number) => (cores >= 4 ? Math.min(max, Math.max(3, Math.ceil(max / 2))) : 1);

/** De quantos pedidos pela regra o servidor aguenta agora: um por núcleo parado e pela memória livre. Um sempre vai. */
export const engineRoom = (asked: number, idleCores: number, spareMb: number) => Math.max(1, Math.min(asked, Math.floor(idleCores), Math.floor(spareMb / ENGINE_MB)));

interface Sample { at: number; engines: EngineSample[]; cpu: number }
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export class ScalePolicy {
  private samples: Sample[] = [];
  private calmSince: number | null = null;
  private lastRebalance = -Infinity;
  /** O que falta ao servidor agora (nulo = dá conta). */
  shortage: Shortage | null = null;

  constructor(readonly min: number, readonly max: number, private readonly rules: Rules = RULES) {}

  /** Mudou a quantidade de motores: as medidas de antes não valem mais. */
  reset() {
    this.samples = [];
    this.calmSince = null;
  }

  /** Uma medida (a cada poucos segundos). `memoryShort`: não cabe mais um motor na memória livre. */
  push(at: number, engines: EngineSample[], cpu: number, memoryShort = false): Decision | null {
    const r = this.rules, n = engines.length;
    if (!n) return null;
    if (this.samples.length && this.samples.at(-1)!.engines.length !== n) this.reset();
    this.samples.push({ at, engines, cpu });
    const start = at - r.upMs;
    // Guarda uma medida anterior à janela: é ela que prova que a janela inteira foi observada.
    while (this.samples.length > 2 && this.samples[1]!.at <= start) this.samples.shift();
    if (this.samples[0]!.at <= at - r.rushMs && n < this.max && !memoryShort) {
      const last = this.samples.filter((s) => s.at >= at - r.rushMs);
      if (avg(last.map((s) => avg(s.engines.map((e) => e.load)))) >= r.rush && avg(last.map((s) => s.cpu)) < r.cpuFull) {
        this.calmSince = null;
        this.shortage = null;
        return { do: 'up', count: Math.min(n, this.max - n) };
      }
    }
    if (this.samples[0]!.at > start) return null;

    const load = new Map(engines.map((e) => [e.id, avg(this.samples.map((s) => s.engines.find((x) => x.id === e.id)?.load ?? 0))]));
    const total = [...load.values()].reduce((a, b) => a + b, 0), mean = total / n, machine = avg(this.samples.map((s) => s.cpu));

    this.shortage = null;
    if (mean >= r.up) {
      this.calmSince = null;
      if (n < this.max && machine < r.cpuFull && !memoryShort) return { do: 'up', count: 1 };
      if (machine >= r.cpuFull) this.shortage = 'cpu';
      else if (n < this.max) this.shortage = 'memory';
      else if (mean >= r.full) this.shortage = 'max';
      return null;
    }

    const byLoad = [...load].sort((a, b) => b[1] - a[1]);
    if (n > 1 && byLoad[0]![1] >= r.hot && byLoad[0]![1] - byLoad.at(-1)![1] >= r.skew && at - this.lastRebalance >= r.rebalanceMs) {
      this.lastRebalance = at;
      return { do: 'rebalance', id: byLoad[0]![0] };
    }

    if (n > this.min && total / (n - 1) <= r.down) {
      this.calmSince ??= at;
      if (at - this.calmSince >= r.downMs) {
        // Nunca o que comanda as ligações; entre os outros, o que incomoda menos gente.
        const out = byLoad.filter(([id]) => !engines.find((e) => e.id === id)!.leader).at(-1);
        if (out) return { do: 'down', id: out[0] };
      }
    } else this.calmSince = null;
    return null;
  }
}

/**
 * Para qual motor vai a conexão nova: o que tem menos conexões, com desconto para quem está ocupado (o que comanda as
 * ligações trabalha mais com as mesmas telas abertas).
 */
export function pickEngine<T extends { load: number; connections: number }>(engines: T[]): T | undefined {
  let best: T | undefined, score = Infinity;
  for (const e of engines) {
    const s = (e.connections + 1) * (0.25 + e.load);
    if (s < score) { best = e; score = s; }
  }
  return best;
}
