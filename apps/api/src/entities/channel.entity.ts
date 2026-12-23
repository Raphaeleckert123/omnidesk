import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type ChannelType = 'webchat' | 'whatsapp' | 'voice' | 'telegram' | 'messenger' | 'instagram' | 'email';

/** Canais de mensagem (texto) que o atendente responde pelo painel. */
export const MESSAGING_TYPES: ChannelType[] = ['webchat', 'whatsapp', 'telegram', 'messenger', 'instagram', 'email'];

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
  /** WhatsApp: receber ligações (Calling API). Desligado só quando false. */
  callingEnabled?: boolean;
  /** WhatsApp: setor que atende as ligações (padrão: o setor padrão do canal). */
  callingDepartmentId?: string | null;
  /** WhatsApp: ID do número na Cloud API. */
  phoneNumberId?: string;
  /** WhatsApp: 'embedded' quando conectado pelo botão "Conectar WhatsApp" (usa o app da Meta do servidor). Só a API define. */
  onboarding?: 'manual' | 'embedded';
  /** WhatsApp: número exibido (ex.: +55 11 99999-0000), preenchido na conexão rápida. */
  displayPhone?: string;
  /** WhatsApp: etapas da conexão rápida que ainda falharam (registro do número, inscrição do webhook). */
  setupPending?: ('register' | 'subscribe')[];
  /** Messenger: ID da página do Facebook (filtra os eventos recebidos). */
  pageId?: string;
  /** Instagram: ID da conta profissional do Instagram (filtra os eventos recebidos). */
  igAccountId?: string;
  /** Telegram: @ do bot (preenchido ao salvar o token). */
  botUsername?: string;
  /** E-mail: caixa lida por IMAP e respostas por SMTP (a senha fica em `secrets`). */
  email?: EmailSettings;
  /** Webchat: cor principal do widget. */
  color?: string;
  /** Voz: tronco SIP da operadora (a senha fica em `secrets`). */
  trunk?: TrunkSettings;
  /** Voz: linha interna do tipo interfone (página /interfone no navegador), sem operadora. */
  intercom?: boolean;
  /** Voz: URA, fila, gravação e tempos. */
  voice?: VoiceSettings;
  /** Assistente de IA deste canal (sem isto, segue a configuração da empresa). */
  ai?: ChannelAiSettings;
}

/**
 * IA por canal. "inherit" usa a configuração da empresa; "off" desliga a IA neste canal (robô, copiloto, resumo e
 * classificação); "custom" usa os campos abaixo, sobre o provedor e a chave da empresa.
 */
export interface ChannelAiSettings {
  mode: 'inherit' | 'off' | 'custom';
  /** Nome do assistente neste canal (vazio = o da empresa). */
  assistantName?: string;
  /** Orientações só deste canal, somadas às da empresa. */
  instructions?: string;
  /** Modelo neste canal, do mesmo provedor da empresa (vazio = o da empresa). */
  model?: string;
  /** Sem fluxo no canal: o assistente atende primeiro e passa para um humano quando precisar. */
  autoReply?: boolean;
  /** Mensagem antes da primeira resposta do assistente (opcional). */
  welcome?: string;
  /** Respostas do assistente antes de passar para um humano (1 a 20, padrão 8). */
  maxTurns?: number;
  /** Copiloto (sugerir resposta) para os atendentes deste canal. */
  copilot?: boolean;
  autoClassify?: boolean;
  autoSummary?: boolean;
}

export interface EmailSettings {
  /** Endereço da caixa de atendimento (remetente das respostas). */
  address?: string;
  /** Nome do remetente (padrão: nome do canal). */
  fromName?: string;
  /** Usuário do login (padrão: o próprio endereço). */
  username?: string;
  imapHost?: string;
  imapPort?: number;
  /** IMAP com TLS direto (porta 993). false = sem TLS (só em rede interna). */
  imapSecure?: boolean;
  /** Pasta lida (padrão INBOX). */
  folder?: string;
  smtpHost?: string;
  smtpPort?: number;
  /** tls = porta 465; starttls = porta 587; none = sem criptografia (só em rede interna). */
  smtpSecurity?: 'tls' | 'starttls' | 'none';
  /** Aceita certificado próprio do servidor de e-mail interno. */
  allowSelfSigned?: boolean;
}

export interface TrunkSettings {
  /** Endereço do servidor SIP da operadora (ex.: sip.operadora.com.br ou 200.0.0.10). */
  host: string;
  port?: number;
  /** tls = sinalização cifrada (porta 5061); combine com srtp para cifrar também o áudio. */
  transport?: 'udp' | 'tcp' | 'tls';
  /** Áudio cifrado com a operadora (SRTP/SDES). Exige transport tls. */
  srtp?: boolean;
  /**
   * IPs (ou faixas CIDR) de onde a operadora manda chamadas, além do próprio host. Só esses IPs (e a rede interna)
   * conseguem falar SIP com o PABX: o resto é recusado antes de qualquer tentativa de senha.
   */
  allowedIps?: string[];
  /** Máximo de chamadas simultâneas neste tronco (entrada + saída). Protege contra inundação e conta alta. */
  maxCalls?: number;
  /** Usuário/conta SIP fornecido pela operadora. */
  username?: string;
  /** Registrar na operadora (a maioria das operadoras de varejo exige). Sem registro, a operadora envia por IP. */
  register?: boolean;
  /** Números que a operadora entregou nesta linha e podem aparecer para o cliente nas ligações feitas. */
  fromNumbers?: { number: string; label?: string }[];
  /** O que aparece quando o ramal não tem um número próprio. */
  fromNumber?: string;
  /** Onde o número vai: 'pai' = P-Asserted-Identity, mantendo a conta no From (padrão); 'from' = no próprio From. */
  callerIdMode?: 'pai' | 'from';
}

export interface IvrOption {
  /** Tecla (0-9). */
  digit: string;
  departmentId: string;
  /** Fila extra do setor (sem isto, a fila principal). */
  queueId?: string | null;
  /** Prioridade na fila (0 a 9; maior passa na frente). */
  priority?: number;
}

/** Ligações de saída (clicar para ligar) e as travas contra fraude de tarifação. */
export interface OutboundSettings {
  /** Desligado por padrão: o administrador liga de propósito. */
  enabled?: boolean;
  /** Celulares do Brasil (padrão: sim). */
  mobile?: boolean;
  /** Fixos do Brasil (padrão: sim). */
  landline?: boolean;
  /** 0800 e 0300 (padrão: sim). 0500 e 0900 nunca. */
  tollFree?: boolean;
  /** Internacional (padrão: não), só para os DDIs de countryCodes. */
  international?: boolean;
  countryCodes?: string[];
  /** Prefixos sempre bloqueados, comparados com o número nacional (DDD + número). */
  blockedPrefixes?: string[];
  /** Ligações por atendente por hora (padrão 60). */
  maxPerAgentHour?: number;
  /** Ligações de saída ao mesmo tempo na empresa (padrão 10). */
  maxConcurrent?: number;
  /** Ligações de saída por dia na empresa (padrão 2000). */
  maxPerDay?: number;
  /** Duração máxima de uma ligação de saída, em minutos (padrão 180; 0 = sem limite). */
  maxMinutesPerCall?: number;
  /** Minutos de ligação de saída por 24 horas na empresa (padrão 10000; 0 = sem limite). */
  maxMinutesPerDay?: number;
  /** Quem pode digitar um número qualquer (os outros só ligam para contatos já cadastrados). Padrão: supervisores. */
  manualDial?: 'nobody' | 'supervisors' | 'everyone';
  /** Como mandar o número para a operadora: +5551..., 51..., 051... ou 0 + CSP + DDD + número. Padrão: ddd. */
  dialFormat?: 'e164' | 'ddd' | 'zero_ddd' | 'csp';
  /** Código da operadora de longa distância: entra sozinho nas ligações para outro DDD e para fora do país. */
  csp?: string;
  /** DDD da linha: completa o número digitado sem DDD e separa o que é ligação local. */
  localDdd?: string;
  /** Só permite ligar no horário de atendimento da empresa. */
  onlyBusinessHours?: boolean;
  /** Outro canal de voz por onde discar quando a operadora desta linha falha. */
  backupChannelId?: string | null;
}

/** Quem passa na frente na fila do telefone. */
export interface VoicePriorityRules {
  /** Clientes com estas etiquetas entram com pelo menos esta prioridade. */
  tags?: { tagId: string; priority: number }[];
  /** +1 para quem desistiu de esperar nos últimos N minutos (0 = desligado). */
  repeatMinutes?: number;
  /** +1 para quem já tem um atendimento em andamento por qualquer canal. */
  openConversation?: boolean;
}

export interface VoiceSettings {
  /** Fila padrão quando não há URA ou nenhuma tecla (sem isto, o setor padrão do canal). */
  defaultQueueId?: string | null;
  priority?: VoicePriorityRules;
  /** Opções da URA. Sem opções (ou sem o áudio "menu"), a chamada vai direto para o setor padrão. */
  ivr?: IvrOption[];
  /** Segundos esperando a tecla da URA antes de seguir para o setor padrão. */
  ivrTimeoutSeconds?: number;
  /** Pede o CPF/CNPJ (teclado) antes do menu para reconhecer o cliente; precisa do áudio "documento". */
  identifyDocument?: boolean;
  /** Gravar as chamadas atendidas (avise o cliente no áudio de saudação, LGPD). */
  record?: boolean;
  /** Tempo máximo na fila; depois disso vai para o setor de transbordo ou encerra com aviso. */
  maxWaitSeconds?: number;
  overflowDepartmentId?: string | null;
  /** Segundos de pós-atendimento antes do atendente voltar a receber chamadas. */
  wrapUpSeconds?: number;
  /** Segundos tocando no ramal do atendente antes de oferecer ao próximo. */
  ringSeconds?: number;
  /** Nível de serviço: chamada atendida em até N segundos conta como dentro da meta (padrão 20). */
  slaSeconds?: number;
  /** Apaga as gravações depois de N dias (0 ou vazio = guarda para sempre). LGPD: guarde só o necessário. */
  recordingRetentionDays?: number;
  outbound?: OutboundSettings;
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
