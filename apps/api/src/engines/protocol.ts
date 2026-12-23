// Mensagens entre o gerente (manager.ts) e cada motor (engine.ts), e o que a tela mostra.
import type { Shortage } from './policy.js';

export const SHORTAGE_TEXT: Record<Shortage, string> = {
  max: 'Todos os motores estão cheios: hora de aumentar o servidor',
  cpu: 'O processador do servidor está no limite, e outro motor só dividiria o mesmo processador: hora de aumentar o servidor',
  memory: 'Falta memória livre para ligar mais um motor: hora de aumentar o servidor',
};

export type FromEngine =
  | { t: 'ready' }
  | { t: 'load'; load: number; leader: boolean; screens: number; connections: number };

export type ToEngine =
  /** Acompanhada da conexão aceita pelo gerente. */
  | { t: 'conn' }
  /** Solta esta parte das telas; elas reconectam sozinhas em outro motor. */
  | { t: 'shed'; share: number }
  /** Termina o que está fazendo e sai. */
  | { t: 'drain' }
  | { t: 'state'; state: EnginesState }
  | { t: 'note'; text: string; warn?: boolean };

export interface EnginesState {
  automatic: boolean;
  min: number; max: number;
  cores: number;
  /** Processador do servidor inteiro, de 0 a 1. */
  cpu: number;
  engines: { id: number; load: number; leader: boolean; screens: number; status: 'starting' | 'on' | 'leaving'; since: number }[];
  /** O que falta ao servidor neste momento. */
  shortage: Shortage | null;
  /** Última vez que faltou, para quem não estava olhando. */
  lastShortage: { at: number; reason: Shortage } | null;
  changes: { at: number; from: number; to: number; text: string }[];
}
