import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import type { BusinessHours } from './tenant.entity.js';

/**
 * Como a fila escolhe o atendente:
 * - skill: maior habilidade; empate, quem está livre há mais tempo (padrão);
 * - longest_idle: quem está livre há mais tempo;
 * - round_robin: em rodízio, um depois do outro;
 * - fewest_calls: quem atendeu menos chamadas hoje;
 * - ring_all: toca em todos os livres ao mesmo tempo; o primeiro que atender fica com a chamada.
 */
export const QUEUE_STRATEGIES = ['skill', 'longest_idle', 'round_robin', 'fewest_calls', 'ring_all'] as const;
export type QueueStrategy = (typeof QUEUE_STRATEGIES)[number];

/** Para onde vai a chamada quando a fila não consegue atender. "announce" = aviso gravado e desliga. */
export type OverflowAction = { type: 'queue'; queueId: string } | { type: 'announce' };

export interface QueueOverflow {
  /** Esperou mais que o tempo máximo. */
  timeout?: OverflowAction;
  /** A fila já está com o número máximo de chamadas esperando. */
  full?: OverflowAction;
  /** Nenhum atendente da fila está logado no telefone. */
  empty?: OverflowAction;
  /** Fora do horário da fila. */
  closed?: OverflowAction;
}

/**
 * Fila de atendimento por telefone. Todo setor tem a sua fila principal (mesmo id do setor, criada sozinha) e o
 * administrador pode criar filas extras do mesmo setor. Campos nulos seguem a configuração do canal de voz.
 */
@Entity('voice_queues')
export class VoiceQueue {
  @PrimaryColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  /** Setor dono das conversas desta fila (quem enxerga o histórico). */
  @Column('uuid') departmentId: string;
  /** Nome da fila extra (a principal usa o nome do setor). */
  @Column({ type: 'varchar', length: 80, nullable: true }) name: string | null;
  @Column({ type: 'varchar', length: 14, default: 'skill' }) strategy: QueueStrategy;
  /** "department": os membros do setor. "custom": a lista da própria fila (com níveis e horários). */
  @Column({ type: 'varchar', length: 10, default: 'department' }) membership: 'department' | 'custom';
  @Column({ type: 'smallint', nullable: true }) ringSeconds: number | null;
  @Column({ type: 'smallint', nullable: true }) wrapUpSeconds: number | null;
  @Column({ type: 'int', nullable: true }) maxWaitSeconds: number | null;
  /** Limite de chamadas esperando; passou disso, aplica "full". */
  @Column({ type: 'smallint', nullable: true }) maxWaiting: number | null;
  /** Segundos de espera para cada nível de reserva entrar (nível 2 após N, nível 3 após 2N...). */
  @Column({ type: 'int', default: 0 }) tierDelaySeconds: number;
  /** A cada N segundos de espera a chamada ganha 1 ponto de prioridade (0 = desligado). */
  @Column({ type: 'int', default: 0 }) agingSeconds: number;
  /** Segundos esperando o atendente da última ligação do cliente antes de ir para qualquer um (0 = desligado). */
  @Column({ type: 'int', default: 0 }) stickySeconds: number;
  /** Intervalo do anúncio da posição na fila (0 = desligado). */
  @Column({ type: 'int', default: 0 }) announceSeconds: number;
  /** Oferece "tecle 1 para pedir retorno" enquanto espera. */
  @Column({ default: false }) callback: boolean;
  /** Pesquisa de satisfação por telefone (nota de 1 a 5) depois que o atendente desliga. */
  @Column({ default: false }) survey: boolean;
  /** Meta de nível de serviço: atendidas em até N segundos... */
  @Column({ type: 'smallint', nullable: true }) slaSeconds: number | null;
  /** ...em pelo menos X% das chamadas (painel e alertas). */
  @Column({ type: 'smallint', default: 80 }) slaTarget: number;
  /** Alerta no painel quando a maior espera passa disto (nulo = sem alerta). */
  @Column({ type: 'int', nullable: true }) alertWaitSeconds: number | null;
  /** Horário próprio da fila (nulo ou desativado = segue o da empresa). */
  @Column({ type: 'jsonb', nullable: true }) hours: BusinessHours | null;
  @Column({ type: 'jsonb', default: () => "'{}'" }) overflow: QueueOverflow;
  /** Áudios próprios já enviados (nome → data do envio). */
  @Column({ type: 'jsonb', default: () => "'{}'" }) prompts: Record<string, string>;
  @Column({ type: 'int', default: 0 }) position: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}

/** Atendente de uma fila com membros próprios. */
@Entity('voice_queue_members')
export class VoiceQueueMember {
  @PrimaryColumn('uuid') queueId: string;
  @Index() @PrimaryColumn('uuid') userId: string;
  @Index() @Column('uuid') tenantId: string;
  /** 1 = titular; 2, 3... = reserva (entra conforme a espera da fila). */
  @Column({ type: 'smallint', default: 1 }) level: number;
  @Column({ type: 'smallint', default: 5 }) skill: number;
  /** Escala na fila (nulo = sempre). */
  @Column({ type: 'jsonb', nullable: true }) hours: BusinessHours | null;
}
