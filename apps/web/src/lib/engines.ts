export type Shortage = 'max' | 'cpu' | 'memory';
export interface EnginesState {
  automatic: boolean; min: number; max: number; cores: number; cpu: number;
  engines: { id: number; load: number; leader: boolean; screens: number; status: 'starting' | 'on' | 'leaving'; since: number }[];
  shortage: Shortage | null;
  lastShortage: { at: number; reason: Shortage } | null;
  changes: { at: number; from: number; to: number; text: string }[];
}

export const SHORTAGE: Record<Shortage, string> = {
  max: 'Todos os motores estavam cheios.',
  cpu: 'O processador do servidor chegou no limite. Ligar outro motor só dividiria o mesmo processador.',
  memory: 'Faltou memória livre para ligar mais um motor.',
};
/** Por quanto tempo o aviso fica para quem não estava olhando na hora. */
export const SHORTAGE_KEEP_MS = 24 * 3_600_000;
export const recentShortage = (s: EnginesState | null) => (s?.lastShortage && Date.now() - s.lastShortage.at < SHORTAGE_KEEP_MS ? s.lastShortage : null);
