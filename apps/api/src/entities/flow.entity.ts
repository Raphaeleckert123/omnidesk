import { encryptedJson } from '../common/crypto.js';
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type FlowNodeType = 'start' | 'message' | 'menu' | 'question' | 'condition' | 'http' | 'ai' | 'identify' | 'transfer' | 'end';

export interface FlowNode {
  id: string;
  type: FlowNodeType;
  position: { x: number; y: number };
  data: Record<string, any>;
}

export interface FlowEdge {
  id: string;
  source: string;
  /** Saída do bloco de origem (ex.: "next", id da opção do menu, "open"/"closed", "success"/"error"). */
  sourceHandle: string | null;
  target: string;
}

export interface FlowGraph { nodes: FlowNode[]; edges: FlowEdge[] }

/** Fluxo de chatbot/URA. O rascunho pode ser editado à vontade; os canais usam só a versão publicada. */
@Entity('flows')
export class Flow {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ length: 80 }) name: string;
  /** Cifrado em repouso: os blocos HTTP podem levar cabeçalhos com chaves de acesso (Authorization). */
  @Column({ type: 'jsonb', transformer: encryptedJson }) draft: FlowGraph;
  @Column({ type: 'jsonb', nullable: true, transformer: encryptedJson }) published: FlowGraph | null;
  @Column({ type: 'timestamptz', nullable: true }) publishedAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
