import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

export interface TimeRange { start: string; end: string } // "08:00" - "18:00"

export interface BusinessHours {
  enabled: boolean;
  timezone: string; // ex.: America/Sao_Paulo
  /** Chave = dia da semana (0 = domingo ... 6 = sábado). */
  days: Record<string, TimeRange[]>;
  /** Datas sem expediente, formato AAAA-MM-DD. */
  holidays: string[];
  offHoursMessage: string;
}

export interface AiSettings {
  enabled: boolean;
  /** anthropic, openai, gemini, groq, deepseek, mistral, openrouter, local ou custom (ver ai/ai-config.ts). */
  provider: string;
  model: string;
  /** Só para "local" e "custom": URL base da API compatível com OpenAI (ex.: http://ollama:11434/v1). */
  baseUrl: string | null;
  /** Nome do assistente que aparece para o cliente. */
  assistantName: string;
  /** Orientações da empresa para a IA (tom de voz, o que pode ou não prometer...). */
  instructions: string;
  /** Classificar assunto, sentimento e urgência quando a conversa entra na fila. */
  autoClassify: boolean;
  /** Gerar resumo automático ao finalizar o atendimento. */
  autoSummary: boolean;
  /** Trocar CPF, CNPJ e números de cartão por marcadores antes de enviar à IA. */
  maskSensitive: boolean;
  /** Limite de tokens por mês (0 = sem limite). */
  monthlyTokenLimit: number;
  /** Chave da empresa no provedor de IA, criptografada (AES-256-GCM). Nunca sai da API. */
  apiKeyEnc?: string | null;
  /** Ao finalizar um atendimento humano: a IA avalia o atendente (cordialidade, clareza, resolução...). */
  autoReview?: boolean;
  /** O atendente vê a avaliação dos próprios atendimentos. */
  reviewVisibleToAgent?: boolean;
  /** Critérios ou regras da empresa para a avaliação (ex.: "sempre informar o protocolo"). */
  reviewGuidelines?: string;
}

/** Transcrição de áudio (API compatível com o Whisper da OpenAI: /audio/transcriptions). */
export interface TranscriptionSettings {
  enabled: boolean;
  /** openai, groq, local (whisper.cpp, faster-whisper, Speaches...) ou custom. */
  provider: 'openai' | 'groq' | 'local' | 'custom';
  model: string;
  baseUrl: string | null;
  /** Código do idioma (ex.: pt). Vazio = detectar. */
  language: string;
  /** Transcrever sozinho os áudios das conversas (mensagens de voz). */
  autoAudio: boolean;
  /** Transcrever sozinho as gravações das ligações. */
  autoCalls: boolean;
  /** Limite de minutos de áudio por mês (0 = sem limite). */
  monthlyMinutes: number;
  apiKeyEnc?: string | null;
}

export interface CsatSettings {
  enabled: boolean;
  question: string;
  thanks: string;
  /** Nota até 3: pede um comentário. */
  askComment: boolean;
  commentQuestion: string;
  /** Horas que a pesquisa espera a resposta depois de finalizar. */
  validHours: number;
}

/**
 * Prazos de guarda (LGPD). 0 = guardar sem prazo. Conversas: mensagens, anexos e análises dos atendimentos
 * finalizados há mais de N dias são apagados (ficam protocolo, datas e notas para os relatórios).
 */
export interface PrivacySettings {
  conversationDays: number;
  recordingDays: number;
  mediaDays: number;
  /** Anonimiza contatos sem cadastro de cliente cujos atendimentos já foram todos apagados. */
  anonymizeContacts: boolean;
}

/**
 * Disjuntor da IA: desliga o atendimento automático da IA (e só ele) em incidente em massa ou quando o consumo de tokens dispara.
 * Os clientes passam a ir direto para a fila humana com um aviso. Volta ao normal sozinho (automático) ou por botão (manual).
 */
export interface AiBreakerSettings {
  /** Liga os gatilhos automáticos abaixo (o botão manual funciona sempre). */
  auto: boolean;
  /** Fila (aguardando atendente) com este tanto ou mais desliga a IA. 0 = não usar. */
  queueAbove: number;
  /** Fila com este tanto ou menos, por `cooldownMin` minutos, religa a IA. */
  recoverBelow: number;
  /** Tokens por hora (janela móvel) acima disso desliga a IA. 0 = não usar. */
  tokensPerHour: number;
  /** Respostas da IA por conversa em 10 minutos (corta laço e abuso). 0 = sem limite. */
  turnsPer10Min: number;
  /** Minutos de calma antes de religar sozinho. */
  cooldownMin: number;
  /** Aviso enviado ao cliente enquanto a IA está desligada. */
  message: string;
  state?: { active: boolean; source: 'manual' | 'queue' | 'tokens'; since: string; by?: string | null; calmSince?: string | null };
}

/** Regras da fila para o atendente que puxa uma conversa à mão (a distribuição automática sempre respeita o limite de cada um). */
export interface QueueSettings {
  /** block = não deixa passar do limite do atendente (+ folga); off = sem limite ao puxar. */
  pullMode: 'block' | 'off';
  /** Vagas extras além do limite de cada atendente, só para quem puxa à mão. */
  pullExtra: number;
  /** Supervisores e administradores podem passar do limite (assumir conversas). */
  supervisorsExempt: boolean;
  /** Aviso automático ao cliente que entra numa fila grande. */
  highDemand: { enabled: boolean; queueAbove: number; message: string };
}

/** Proteção da entrada dos canais: limites de arquivo e lista de links permitidos nas mensagens recebidas. */
export interface InboundGuardSettings {
  files: {
    /** Tamanho máximo por arquivo recebido (MB, até 16). */
    maxMB: number;
    /** Arquivos por minuto de um mesmo cliente (0 = sem limite). */
    perMinute: number;
    /** Megabytes por dia de um mesmo cliente (0 = sem limite). */
    dailyMB: number;
    /** Tipos aceitos dos clientes. */
    allow: Array<'image' | 'audio' | 'video' | 'document'>;
  };
  links: {
    /** off = não mexe nos links; whitelist = só os domínios da lista passam, o resto é removido da mensagem. */
    mode: 'off' | 'whitelist';
    domains: string[];
  };
}

/**
 * Proteção contra flood de atendimentos: um cliente que dispara mensagens sem parar é contido sozinho, e um canal que recebe conversas
 * novas demais entra em contenção (só clientes já cadastrados abrem atendimento; os demais recebem um aviso e tentam depois).
 */
export interface FloodSettings {
  enabled: boolean;
  /** Mensagens por minuto de um mesmo cliente; o excesso é descartado (0 = sem limite). */
  perContactPerMin: number;
  /** Conversas novas por minuto num canal que acionam a contenção (0 = nunca conter). */
  newPerMin: number;
  /** Minutos que a contenção dura (ou até o supervisor liberar). */
  containMin: number;
  /** Aviso enviado a quem foi contido. */
  notice: string;
}

/** Modo incidente: aviso automático de falha em massa, com previsão de normalização, sem entrar na fila. */
export interface IncidentSettings {
  /** Abre o incidente sozinho quando a fila chega a este tamanho (0 = só pelo botão). */
  autoQueueAbove: number;
  /** Encerra sozinho (incidente aberto pela fila) quando a fila cai a este tamanho ou menos. */
  recoverBelow: number;
  /** Minutos de calma antes de encerrar sozinho. */
  cooldownMin: number;
  /** Texto padrão do aviso. */
  defaultMessage: string;
  /** Texto enviado a quem pediu para ser avisado. */
  resolutionMessage: string;
}

/** Envio automático do relatório de telefonia por e-mail. */
export interface VoiceReportSchedule {
  enabled: boolean;
  /** Diário (dia anterior), semanal (segunda a domingo anteriores) ou mensal (mês anterior). */
  frequency: 'daily' | 'weekly' | 'monthly';
  /** Hora do envio no fuso da empresa. */
  hour: number;
  recipients: string[];
  /** Canal de e-mail usado para enviar. */
  channelId: string;
  /** Último período já enviado. */
  lastSent?: string;
  lastError?: string;
}

export interface TenantSettings {
  incident?: IncidentSettings;
  flood?: FloodSettings;
  inbound?: InboundGuardSettings;
  queue?: QueueSettings;
  aiBreaker?: AiBreakerSettings;
  privacy?: PrivacySettings;
  businessHours?: BusinessHours;
  csat?: CsatSettings;
  ai?: AiSettings;
  transcription?: TranscriptionSettings;
  voiceReport?: VoiceReportSchedule;
}

/** Empresa (cliente do SaaS). Todos os dados são isolados por tenantId. */
@Entity('tenants')
export class Tenant {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ length: 120 }) name: string;
  @Column({ length: 60, unique: true }) slug: string;
  @Column({ type: 'jsonb', default: {} }) settings: TenantSettings;
  /** Suspensa pelo administrador da plataforma: ninguém entra no painel e os canais param de atender. */
  @Column({ type: 'timestamptz', nullable: true }) suspendedAt: Date | null;
  @Column({ type: 'varchar', length: 300, nullable: true }) suspendReason: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
