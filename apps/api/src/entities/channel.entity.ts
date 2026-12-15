import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ChannelType = 'webchat' | 'whatsapp' | 'voice';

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
  /** Voz: tronco SIP da operadora (a senha fica em `secrets`). */
  trunk?: TrunkSettings;
  /** Voz: URA, fila, gravação e tempos. */
  voice?: VoiceSettings;
}

export interface TrunkSettings {
  /** Endereço do servidor SIP da operadora (ex.: sip.operadora.com.br ou 200.0.0.10). */
  host: string;
  port?: number;
  transport?: 'udp' | 'tcp';
  /** Usuário/conta SIP fornecido pela operadora. */
  username?: string;
  /** Registrar na operadora (a maioria das operadoras de varejo exige). Sem registro, a operadora envia por IP. */
  register?: boolean;
  /** Número que aparece para o cliente nas ligações feitas (fase 2). */
  fromNumber?: string;
}

export interface IvrOption {
  /** Tecla (0-9). */
  digit: string;
  departmentId: string;
  /** Prioridade na fila (0 a 9; maior passa na frente). */
  priority?: number;
}

export interface VoiceSettings {
  /** Opções da URA. Sem opções (ou sem o áudio "menu"), a chamada vai direto para o setor padrão. */
  ivr?: IvrOption[];
  /** Segundos esperando a tecla da URA antes de seguir para o setor padrão. */
  ivrTimeoutSeconds?: number;
  /** Gravar as chamadas atendidas (avise o cliente no áudio de saudação, LGPD). */
  record?: boolean;
  /** Tempo máximo na fila; depois disso vai para o setor de transbordo ou encerra com aviso. */
  maxWaitSeconds?: number;
  overflowDepartmentId?: string | null;
  /** Segundos de pós-atendimento antes do atendente voltar a receber chamadas. */
  wrapUpSeconds?: number;
  /** Segundos tocando no ramal do atendente antes de oferecer ao próximo. */
  ringSeconds?: number;
  /** Áudios enviados (nome → data do envio). */
  prompts?: Record<string, string>;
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
