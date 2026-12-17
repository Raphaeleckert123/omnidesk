import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Consumo de IA por empresa e por mês (para o limite mensal e o painel de uso). */
@Entity('ai_usage')
export class AiUsage {
  @PrimaryColumn('uuid') tenantId: string;
  /** AAAA-MM */
  @PrimaryColumn({ type: 'varchar', length: 7 }) month: string;
  @Column({ type: 'bigint', default: 0 }) inputTokens: string;
  @Column({ type: 'bigint', default: 0 }) outputTokens: string;
  @Column({ type: 'int', default: 0 }) requests: number;
  /** Transcrições de áudio no mês e segundos de áudio enviados. */
  @Column({ type: 'int', default: 0 }) transcriptions: number;
  @Column({ type: 'int', default: 0 }) audioSeconds: number;
}
