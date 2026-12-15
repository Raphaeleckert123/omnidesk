import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ChannelType = 'webchat' | 'whatsapp';

export interface ChannelSettings {
  /** Mensagem enviada ao abrir um atendimento. */
  greeting?: string;
  /** Pergunta ao cliente qual setor deseja (menu numerado). */
  departmentMenu?: boolean;
  /** Setor usado quando o menu está desligado. */
  defaultDepartmentId?: string | null;
  /** Fluxo de chatbot publicado usado neste canal (substitui o menu simples). */
  flowId?: string | null;
  /** WhatsApp: ID da conta do WhatsApp Business (para listar templates). */
  wabaId?: string;
  /** WhatsApp: ID do número na Cloud API. */
  phoneNumberId?: string;
  /** Webchat: cor principal do widget. */
  color?: string;
  /** WhatsApp: 'embedded' quando conectado pelo botão "Conectar com o Facebook" (usa o app da Meta do servidor). */
  onboarding?: 'manual' | 'embedded';
  /** WhatsApp: número exibido (ex.: +55 51 99999-0000), preenchido na conexão rápida. */
  displayPhone?: string;
  /** WhatsApp: etapas da conexão rápida que ainda falharam (registro do número, inscrição do webhook). */
  setupPending?: ('register' | 'subscribe')[];
}

@Entity('channels')
export class Channel {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Column({ type: 'varchar', length: 20 }) type: ChannelType;
  @Column({ length: 80 }) name: string;
  @Column({ default: true }) active: boolean;
  /** Identificador público (webchat: vai no snippet; whatsapp: usado na URL do webhook). */
  @Index({ unique: true }) @Column({ length: 64 }) publicKey: string;
  @Column({ type: 'jsonb', default: {} }) settings: ChannelSettings;
  /** Segredos do canal (tokens de API) criptografados — nunca retornados pela API. */
  @Column({ type: 'text', nullable: true, select: false }) secrets: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
