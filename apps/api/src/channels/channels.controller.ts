import { sel } from '../common/types.js';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import { Throttle } from '@nestjs/throttler';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsHexColor, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt, randomToken } from '../common/crypto.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel, Department, Flow, Tag, Tenant, VoiceQueue } from '../entities/index.js';
import type { ChannelSettings, ChannelType } from '../entities/channel.entity.js';
import { WhatsAppClient, type WhatsAppSecrets } from '../whatsapp/whatsapp.client.js';
import { EmbeddedSignupService } from '../whatsapp/embedded-signup.service.js';
import { TelegramClient, type TelegramSecrets } from './telegram.client.js';
import { EmailService, type EmailSecrets } from './email.service.js';
import { AsteriskConfigService, isIpOrCidr, SAFE_CONF_VALUE } from '../voice/asterisk-config.service.js';
import { tooBroad, trunkProblem } from '../voice/trunk-rules.js';
import { PROMPTS } from '../voice/prompts.js';
import { lookup } from 'node:dns/promises';
import { hostsFromEnv, isBlockedAddress } from '../common/safe-fetch.js';
import { DDD_CODES } from '../voice/outbound.js';

/** Cópia sem as chaves undefined (campos opcionais não enviados). */
const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// Tudo que vai para a configuração do Asterisk passa por SAFE_CONF_VALUE (sem espaço, ';', '[', ']', aspas ou '#'):
// impede que um valor digitado no painel injete linhas na configuração do PABX.
const CONF_MSG = 'Use só letras, números e . - _ @ : + (sem espaços, ponto e vírgula ou colchetes)';

class LineNumberDto {
  @Transform(trim) @Matches(/^\+?\d{8,15}$/, { message: 'Número de saída: só dígitos (de 8 a 15), do jeito que a operadora pede' }) number: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) label?: string;
}

class TrunkDto {
  @Transform(trim) @IsString() @Matches(/^[A-Za-z0-9.-]{1,120}$/, { message: 'Servidor SIP: informe o domínio ou IP da operadora' }) host: string;
  @IsOptional() @IsInt() @Min(1) @Max(65535) port?: number;
  @IsOptional() @IsIn(['udp', 'tcp', 'tls']) transport?: 'udp' | 'tcp' | 'tls';
  @IsOptional() @IsBoolean() srtp?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @Transform(({ value }) => (Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v.trim() : v)).filter(Boolean) : value))
  @IsString({ each: true }) @Matches(/^[0-9a-fA-F.:/]{2,43}$/, { each: true, message: 'IPs da operadora: um IP ou faixa (ex.: 200.0.0.10 ou 200.0.0.0/24) por linha' }) allowedIps?: string[];
  @IsOptional() @IsInt() @Min(1) @Max(5000) maxCalls?: number;
  @IsOptional() @Transform(trim) @IsString() @Matches(SAFE_CONF_VALUE, { message: `Usuário SIP: ${CONF_MSG}` }) username?: string;
  @IsOptional() @IsBoolean() register?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => LineNumberDto) fromNumbers?: LineNumberDto[];
  @IsOptional() @Transform(trim) @Matches(/^\+?\d{8,15}$/, { message: 'Número de saída: só dígitos (de 8 a 15), do jeito que a operadora pede' }) fromNumber?: string;
  @IsOptional() @IsIn(['pai', 'from']) callerIdMode?: 'pai' | 'from';
}

class IvrOptionDto {
  @Matches(/^[0-9]$/, { message: 'Tecla da URA: um dígito de 0 a 9' }) digit: string;
  @IsUUID() departmentId: string;
  @IsOptional() @IsUUID() queueId?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(9) priority?: number;
}

class PriorityTagDto {
  @IsUUID() tagId: string;
  @IsInt() @Min(1) @Max(9) priority: number;
}

class PriorityDto {
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => PriorityTagDto) tags?: PriorityTagDto[];
  @IsOptional() @IsInt() @Min(0) @Max(10080) repeatMinutes?: number;
  @IsOptional() @IsBoolean() openConversation?: boolean;
}

class OutboundDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsBoolean() mobile?: boolean;
  @IsOptional() @IsBoolean() landline?: boolean;
  @IsOptional() @IsBoolean() tollFree?: boolean;
  @IsOptional() @IsBoolean() international?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @Matches(/^[1-9]\d{0,2}$/, { each: true, message: 'DDI: só números (ex.: 1, 351)' }) countryCodes?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @Matches(/^\d{2,15}$/, { each: true, message: 'Prefixos bloqueados: só números' }) blockedPrefixes?: string[];
  @IsOptional() @IsInt() @Min(1) @Max(1000) maxPerAgentHour?: number;
  @IsOptional() @IsInt() @Min(1) @Max(5000) maxConcurrent?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000000) maxPerDay?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1440) maxMinutesPerCall?: number;
  @IsOptional() @IsInt() @Min(0) @Max(10000000) maxMinutesPerDay?: number;
  @IsOptional() @IsIn(['nobody', 'supervisors', 'everyone']) manualDial?: 'nobody' | 'supervisors' | 'everyone';
  @IsOptional() @IsIn(['e164', 'ddd', 'zero_ddd', 'csp']) dialFormat?: 'e164' | 'ddd' | 'zero_ddd' | 'csp';
  @IsOptional() @Matches(/^\d{2}$/, { message: 'Código da operadora (CSP): dois dígitos' }) csp?: string;
  @IsOptional() @IsIn(DDD_CODES, { message: 'DDD local inexistente' }) localDdd?: string;
  @IsOptional() @IsBoolean() onlyBusinessHours?: boolean;
  @IsOptional() @IsUUID() backupChannelId?: string | null;
}

class VoiceDto {
  @IsOptional() @IsUUID() defaultQueueId?: string | null;
  @IsOptional() @ValidateNested() @Type(() => PriorityDto) priority?: PriorityDto;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => IvrOptionDto) ivr?: IvrOptionDto[];
  @IsOptional() @IsInt() @Min(2) @Max(30) ivrTimeoutSeconds?: number;
  @IsOptional() @IsBoolean() identifyDocument?: boolean;
  @IsOptional() @IsBoolean() record?: boolean;
  @IsOptional() @IsInt() @Min(15) @Max(3600) maxWaitSeconds?: number;
  @IsOptional() @IsUUID() overflowDepartmentId?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(300) wrapUpSeconds?: number;
  @IsOptional() @IsInt() @Min(5) @Max(60) ringSeconds?: number;
  @IsOptional() @IsInt() @Min(5) @Max(120) slaSeconds?: number;
  @IsOptional() @IsInt() @Min(0) @Max(3650) recordingRetentionDays?: number;
  @IsOptional() @ValidateNested() @Type(() => OutboundDto) outbound?: OutboundDto;
}

class ChannelAiDto {
  @IsIn(['inherit', 'off', 'custom']) mode: 'inherit' | 'off' | 'custom';
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) assistantName?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(4000) instructions?: string;
  @IsOptional() @Transform(trim) @IsString() @Matches(/^[A-Za-z0-9._:/@-]{0,120}$/, { message: 'Modelo: só o identificador (ex.: claude-sonnet-5-5)' }) model?: string;
  @IsOptional() @IsBoolean() autoReply?: boolean;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000) welcome?: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) maxTurns?: number;
  @IsOptional() @IsBoolean() copilot?: boolean;
  @IsOptional() @IsBoolean() autoClassify?: boolean;
  @IsOptional() @IsBoolean() autoSummary?: boolean;
}

const HOST = /^[A-Za-z0-9.-]{1,200}$/;
class EmailDto {
  @Transform(trim) @IsEmail({}, { message: 'E-mail da caixa de atendimento inválido' }) @MaxLength(200) address: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) fromName?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) username?: string;
  @Transform(trim) @Matches(HOST, { message: 'Servidor IMAP: informe o endereço (ex.: imap.gmail.com)' }) imapHost: string;
  @IsOptional() @IsInt() @Min(1) @Max(65535) imapPort?: number;
  @IsOptional() @IsBoolean() imapSecure?: boolean;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) folder?: string;
  @Transform(trim) @Matches(HOST, { message: 'Servidor SMTP: informe o endereço (ex.: smtp.gmail.com)' }) smtpHost: string;
  @IsOptional() @IsInt() @Min(1) @Max(65535) smtpPort?: number;
  @IsOptional() @IsIn(['tls', 'starttls', 'none']) smtpSecurity?: 'tls' | 'starttls' | 'none';
  @IsOptional() @IsBoolean() allowSelfSigned?: boolean;
}

class SettingsDto {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000) greeting?: string;
  @IsOptional() @IsBoolean() departmentMenu?: boolean;
  @IsOptional() @IsUUID() defaultDepartmentId?: string | null;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) phoneNumberId?: string;
  @IsOptional() @IsHexColor() color?: string;
  @IsOptional() @IsUUID() flowId?: string | null;
  @IsOptional() @Transform(trim) @Matches(/^\d{0,30}$/, { message: 'WABA ID deve conter só números' }) wabaId?: string;
  @IsOptional() @ValidateNested() @Type(() => TrunkDto) trunk?: TrunkDto;
  @IsOptional() @IsBoolean() intercom?: boolean;
  @IsOptional() @ValidateNested() @Type(() => VoiceDto) voice?: VoiceDto;
  @IsOptional() @ValidateNested() @Type(() => ChannelAiDto) ai?: ChannelAiDto;
  @IsOptional() @Transform(trim) @Matches(/^\d{0,30}$/, { message: 'ID da página deve conter só números' }) pageId?: string;
  @IsOptional() @Transform(trim) @Matches(/^\d{0,30}$/, { message: 'ID da conta do Instagram deve conter só números' }) igAccountId?: string;
  @IsOptional() @ValidateNested() @Type(() => EmailDto) email?: EmailDto;
}

class SecretsDto {
  @IsOptional() @IsString() @MaxLength(1000) accessToken?: string;
  @IsOptional() @IsString() @MaxLength(200) appSecret?: string;
  @IsOptional() @IsString() @MaxLength(200) verifyToken?: string;
  @IsOptional() @IsString() @Matches(SAFE_CONF_VALUE, { message: `Senha SIP: ${CONF_MSG}` }) sipPassword?: string;
  @IsOptional() @Transform(trim) @Matches(/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/, { message: 'Token do bot inválido: copie o token completo que o @BotFather mostrou' }) botToken?: string;
  @IsOptional() @IsString() @MaxLength(300) password?: string;
}

class EmbeddedSignupDto {
  @IsString() @MinLength(10) @MaxLength(2000) code: string;
  @Transform(trim) @Matches(/^\d{5,30}$/, { message: 'phoneNumberId inválido' }) phoneNumberId: string;
  @Transform(trim) @Matches(/^\d{5,30}$/, { message: 'WABA ID inválido' }) wabaId: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) name?: string;
  @IsOptional() @Matches(/^\d{6}$/, { message: 'O PIN tem 6 dígitos' }) pin?: string;
}

class RetrySetupDto {
  @IsOptional() @Matches(/^\d{6}$/, { message: 'O PIN tem 6 dígitos' }) pin?: string;
}

class CreateChannelDto {
  @IsIn(['webchat', 'whatsapp', 'voice', 'telegram', 'messenger', 'instagram', 'email']) type: ChannelType;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsOptional() @ValidateNested() @Type(() => SettingsDto) settings?: SettingsDto;
  @IsOptional() @ValidateNested() @Type(() => SecretsDto) secrets?: SecretsDto;
}

class UpdateChannelDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @ValidateNested() @Type(() => SettingsDto) settings?: SettingsDto;
  @IsOptional() @ValidateNested() @Type(() => SecretsDto) secrets?: SecretsDto;
}

@Controller('channels')
@Roles('admin')
export class ChannelsController {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(Channel) private readonly repo: Repository<Channel>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Flow) private readonly flows: Repository<Flow>,
    @InjectRepository(VoiceQueue) private readonly queues: Repository<VoiceQueue>,
    @InjectRepository(Tag) private readonly tags: Repository<Tag>,
    private readonly whatsapp: WhatsAppClient,
    private readonly asterisk: AsteriskConfigService,
    private readonly telegram: TelegramClient,
    private readonly email: EmailService,
    private readonly signup: EmbeddedSignupService,
  ) {}

  /** O painel usa para mostrar (ou não) o botão "Conectar WhatsApp". */
  @Get('whatsapp/signup-config')
  signupConfig() {
    return this.signup.publicConfig();
  }

  /** Conexão rápida: recebe o código da janela da Meta e cria o canal já configurado. */
  @Post('whatsapp/embedded-signup')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async embeddedSignup(@CurrentUser() user: AuthUser, @Body() dto: EmbeddedSignupDto, @ClientIp() ip: string) {
    const { channelId, warnings } = await this.signup.connect(user, dto, ip);
    const ch = await this.repo.findOneOrFail({
      where: { id: channelId, tenantId: user.tenantId },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets', 'createdAt'),
    });
    return { channel: this.present(ch), warnings };
  }

  /** Refaz as etapas da conexão rápida que falharam (webhook ou registro do número). */
  @Post(':id/whatsapp/retry-setup')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  retrySetup(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RetrySetupDto, @ClientIp() ip: string) {
    return this.signup.retry(user, id, dto.pin, ip);
  }

  /** Templates aprovados do WhatsApp. Liberado para todos os perfis (atendentes usam no painel). */
  @Roles('admin', 'supervisor', 'agent')
  @Get(':id/templates')
  async templates(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('fresh') fresh?: string) {
    const ch = await this.repo.findOneBy({ id, tenantId: user.tenantId, type: 'whatsapp' });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    return this.whatsapp.listTemplates(id, fresh === 'true');
  }

  /** Testa a conexão IMAP e SMTP de um canal de e-mail. */
  @Post(':id/test')
  async test(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const ch = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    if (ch.type === 'email') {
      const r = await this.email.test(id).catch((err: Error) => ({ imap: err.message, smtp: err.message }));
      return { ok: !r.imap && !r.smtp, ...r };
    }
    if (ch.type === 'telegram') {
      const error = await this.registerTelegram((await this.repo.findOne({ where: { id }, select: sel<Channel>('id', 'publicKey', 'secrets') }))!);
      return { ok: !error, error };
    }
    throw new BadRequestException('Teste disponível para e-mail e Telegram');
  }

  /** Lista resumida de canais ativos para iniciar conversas (todos os perfis). */
  @Roles('admin', 'supervisor', 'agent')
  @Get('active')
  async active(@CurrentUser() user: AuthUser) {
    const rows = await this.repo.findBy({ tenantId: user.tenantId, active: true });
    return rows.map((c) => ({ id: c.id, type: c.type, name: c.name }));
  }

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const rows = await this.repo.find({
      where: { tenantId: user.tenantId }, order: { createdAt: 'ASC' },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets', 'createdAt'),
    });
    return rows.map((c) => this.present(c));
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateChannelDto, @ClientIp() ip: string) {
    await this.assertDepartment(user.tenantId, dto.settings?.defaultDepartmentId);
    await this.assertFlow(user.tenantId, dto.settings?.flowId);
    await this.assertVoice(user.tenantId, dto.type, dto.settings);
    this.assertTypeSettings(dto.type, dto.settings);
    await this.assertMailHosts(dto.settings);
    if (dto.type === 'email' && !dto.settings?.email) throw new BadRequestException('Informe a caixa de e-mail e os servidores IMAP e SMTP');
    const settings: ChannelSettings = { ...(dto.settings ?? {}) };
    if (dto.type === 'telegram' && dto.secrets?.botToken) settings.botUsername = await this.botUsername(dto.secrets.botToken);
    const secrets = this.pickSecrets(dto.type, {}, dto.secrets, true);
    const ch = await this.repo.save(this.repo.create({
      tenantId: user.tenantId, type: dto.type, name: dto.name, publicKey: randomToken(24),
      settings, secrets: secrets ? encrypt(JSON.stringify(secrets)) : null,
    }));
    const webhookError = ch.type === 'telegram' && dto.secrets?.botToken ? await this.registerTelegram(ch) : undefined;
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'channel.create', entity: 'channel', entityId: ch.id, meta: { type: dto.type }, ip });
    if (ch.type === 'voice') void this.asterisk.sync();
    return { ...this.present(ch), ...(webhookError !== undefined ? { webhookError } : {}) };
  }

  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateChannelDto, @ClientIp() ip: string) {
    const ch = await this.repo.findOne({
      where: { id, tenantId: user.tenantId },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets', 'createdAt'),
    });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    await this.assertDepartment(user.tenantId, dto.settings?.defaultDepartmentId);
    await this.assertFlow(user.tenantId, dto.settings?.flowId);
    await this.assertVoice(user.tenantId, ch.type, dto.settings);
    // O webhook do app da Meta entrega pelo ID do número: num canal conectado pelo Facebook ele não pode ser trocado à mão
    // (senão uma empresa passaria a receber as mensagens do número de outra).
    if (ch.settings?.onboarding === 'embedded') {
      for (const k of ['phoneNumberId', 'wabaId'] as const) {
        if (dto.settings?.[k] !== undefined && dto.settings[k] !== ch.settings[k]) throw new BadRequestException('Este canal foi conectado pelo Facebook: o número e a conta não podem ser trocados. Conecte o outro número como um canal novo.');
      }
    }

    if (dto.name !== undefined) ch.name = dto.name;
    if (dto.active !== undefined) ch.active = dto.active;
    // Só o que veio no pedido: campos não enviados chegam como undefined no DTO e apagariam o que está salvo
    // (ex.: salvar só a URA apagava a operadora).
    this.assertTypeSettings(ch.type, dto.settings);
    await this.assertMailHosts(dto.settings);
    if (dto.settings) ch.settings = { ...ch.settings, ...defined(dto.settings) };
    const newBot = ch.type === 'telegram' && dto.secrets?.botToken ? dto.secrets.botToken : null;
    if (newBot) ch.settings = { ...ch.settings, botUsername: await this.botUsername(newBot) };
    if (dto.secrets) {
      const current = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      const next = this.pickSecrets(ch.type, current, dto.secrets, false);
      if (next) ch.secrets = encrypt(JSON.stringify(next));
    }
    if (dto.settings?.voice) ch.settings.voice = { ...(await this.currentVoice(id)), ...defined(dto.settings.voice) };
    await this.repo.save(ch);
    if (ch.type === 'voice') void this.asterisk.sync();
    // Bot novo, ou canal religado: aponta o Telegram para cá de novo.
    const webhookError = ch.type === 'telegram' && (newBot || dto.active === true) ? await this.registerTelegram(ch) : undefined;
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'channel.update', entity: 'channel', entityId: id,
      meta: { name: dto.name, active: dto.active, settings: dto.settings ? { ...dto.settings, ...(dto.settings.email ? { email: { ...dto.settings.email } } : {}) } : undefined, secretsChanged: !!dto.secrets }, ip,
    });
    return { ...this.present(ch), ...(webhookError !== undefined ? { webhookError } : {}) };
  }

  /** Nunca devolve segredos: só indica quais estão configurados. O verifyToken é exibido para colar no painel da Meta. */
  private present(c: Channel) {
    const secrets: WhatsAppSecrets = c.secrets ? JSON.parse(decrypt(c.secrets)) : {};
    const base = { id: c.id, type: c.type, name: c.name, active: c.active, publicKey: c.publicKey, settings: c.settings, createdAt: c.createdAt };
    if (c.type === 'voice') {
      const sip = secrets as { sipPassword?: string };
      return { ...base, hasSipPassword: !!sip.sipPassword, prompts: PROMPTS };
    }
    if (c.type === 'webchat') {
      return {
        ...base,
        embedSnippet: `<script src="${config.publicApiUrl}/widget.js" data-channel="${c.publicKey}" async></script>`,
      };
    }
    if (c.type === 'telegram') {
      const t = secrets as TelegramSecrets;
      return { ...base, webhookUrl: `${config.publicApiUrl}/api/webhooks/telegram/${c.publicKey}`, hasBotToken: !!t.botToken };
    }
    if (c.type === 'email') {
      return { ...base, hasPassword: !!(secrets as EmailSecrets).password };
    }
    return {
      ...base,
      webhookUrl: `${config.publicApiUrl}/api/webhooks/${c.type}/${c.publicKey}`,
      verifyToken: secrets.verifyToken,
      hasAccessToken: !!secrets.accessToken,
      hasAppSecret: !!secrets.appSecret || (c.settings?.onboarding === 'embedded' && !!config.meta.appSecret),
    };
  }

  /** Só os segredos que valem para o tipo do canal; mantém os atuais que não vieram no pedido. */
  private pickSecrets(type: ChannelType, current: Record<string, string>, dto: SecretsDto | undefined, creating: boolean): Record<string, string> | null {
    const given = this.clean(dto) as Record<string, string>;
    const keys: Record<string, string[]> = {
      whatsapp: ['accessToken', 'appSecret', 'verifyToken'], messenger: ['accessToken', 'appSecret', 'verifyToken'], instagram: ['accessToken', 'appSecret', 'verifyToken'],
      telegram: ['botToken'], email: ['password'], voice: ['sipPassword'],
    };
    const allowed = keys[type];
    if (!allowed) return null;
    const out: Record<string, string> = { ...current };
    for (const k of allowed) if (given[k]) out[k] = given[k];
    if (creating && ['whatsapp', 'messenger', 'instagram'].includes(type) && !out.verifyToken) out.verifyToken = randomToken(18);
    if (type === 'telegram' && given.botToken) out.webhookSecret = randomToken(32);
    return out;
  }

  /**
   * Servidor de e-mail do tenant não pode apontar para a rede interna do servidor (varredura de portas, metadados da nuvem).
   * Quem roda um servidor de e-mail próprio na rede local libera o nome em EMAIL_ALLOWED_PRIVATE_HOSTS no .env.
   */
  private async assertMailHosts(s?: SettingsDto) {
    if (!s?.email) return;
    const allowed = hostsFromEnv('EMAIL_ALLOWED_PRIVATE_HOSTS');
    for (const host of [s.email.imapHost, s.email.smtpHost]) {
      if (allowed.has(host.toLowerCase())) continue;
      let addrs: { address: string }[] = [];
      // Nome que não resolve agora não é bloqueado (o servidor de e-mail pode estar fora do ar); só o que resolve para a rede interna.
      try { addrs = await lookup(host, { all: true }); } catch { continue; }
      if (addrs.some((a) => isBlockedAddress(a.address))) throw new BadRequestException(`O servidor "${host}" aponta para a rede interna e não é permitido. O administrador do servidor pode liberá-lo em EMAIL_ALLOWED_PRIVATE_HOSTS.`);
    }
  }

  private assertTypeSettings(type: ChannelType, s?: SettingsDto) {
    if (s?.email && type !== 'email') throw new BadRequestException('Configuração de e-mail só no canal de e-mail');
    if ((s?.phoneNumberId || s?.wabaId) && type !== 'whatsapp') throw new BadRequestException('Número e WABA só existem no WhatsApp');
  }

  private async botUsername(token: string) {
    try {
      return (await this.telegram.getMe(token)).username;
    } catch (err) {
      throw new BadRequestException(`O Telegram recusou o token do bot: ${(err as Error).message}`);
    }
  }

  /** Configura o webhook do bot. Devolve null se deu certo ou o motivo da falha (o canal fica salvo mesmo assim). */
  private async registerTelegram(ch: Channel): Promise<string | null> {
    const secrets = ch.secrets ? (JSON.parse(decrypt(ch.secrets)) as TelegramSecrets) : {};
    if (!secrets.botToken || !secrets.webhookSecret) return 'Token do bot não configurado';
    try {
      await this.telegram.setWebhook(secrets.botToken, `${config.publicApiUrl}/api/webhooks/telegram/${ch.publicKey}`, secrets.webhookSecret);
      return null;
    } catch (err) {
      return `O Telegram não aceitou o endereço do webhook (${(err as Error).message}). Ele precisa ser https e acessível pela internet (PUBLIC_API_URL).`;
    }
  }

  private clean(s?: SecretsDto) {
    return Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0));
  }

  private async assertFlow(tenantId: string, id?: string | null) {
    if (!id) return;
    const flow = await this.flows.findOneBy({ id, tenantId });
    if (!flow) throw new BadRequestException('Fluxo inválido');
    if (!flow.published) throw new BadRequestException('Publique o fluxo antes de usá-lo em um canal');
  }

  /** Setores usados na URA e no transbordo precisam ser da mesma empresa. Tronco é obrigatório no canal de voz. */
  private async assertVoice(tenantId: string, type: ChannelType, s?: SettingsDto) {
    if ((s?.trunk || s?.voice || s?.intercom) && type !== 'voice') throw new BadRequestException('Tronco e URA só existem no canal de voz');
    for (const id of [...(s?.voice?.ivr ?? []).map((o) => o.departmentId), s?.voice?.overflowDepartmentId]) {
      if (id && !(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Setor da URA/transbordo inválido');
    }
    // Fila: a principal tem o id do setor (pode ainda não ter sido criada); as extras precisam existir.
    for (const id of [...(s?.voice?.ivr ?? []).map((o) => o.queueId), s?.voice?.defaultQueueId]) {
      if (id && !(await this.queues.existsBy({ id, tenantId })) && !(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Fila inválida');
    }
    for (const t of s?.voice?.priority?.tags ?? []) {
      if (!(await this.tags.existsBy({ id: t.tagId, tenantId, scope: 'customer' }))) throw new BadRequestException('Etiqueta de prioridade inválida (use etiquetas de cliente)');
    }
    if (s?.trunk?.srtp && s.trunk.transport !== 'tls') throw new BadRequestException('Áudio cifrado (SRTP) exige o transporte TLS');
    if (s?.trunk?.allowedIps?.some((ip) => !isIpOrCidr(ip))) throw new BadRequestException('IPs da operadora: informe IPs ou faixas válidas (ex.: 200.0.0.10 ou 200.0.0.0/24)');
    // Faixa larga demais abriria o PABX da instalação inteira (e as senhas dos ramais de todas as empresas) para a internet.
    if (s?.trunk?.allowedIps?.some(tooBroad)) throw new BadRequestException('IPs da operadora: use um IP ou uma faixa estreita (no mínimo /24)');
    if (s?.trunk?.host) await this.assertTrunk(tenantId, s.trunk);
    const numbers = (s?.trunk?.fromNumbers ?? []).map((n) => n.number);
    if (new Set(numbers).size !== numbers.length) throw new BadRequestException('Números de saída: há número repetido na lista');
    if (s?.trunk?.fromNumber && numbers.length && !numbers.includes(s.trunk.fromNumber)) throw new BadRequestException('O número padrão precisa estar na lista de números da linha');
    if (s?.voice?.outbound?.international && !s.voice.outbound.countryCodes?.length) throw new BadRequestException('Ligações internacionais: liste os países (DDI) liberados');
    if (s?.voice?.outbound?.dialFormat === 'csp' && !s.voice.outbound.csp) throw new BadRequestException('Informe o código da operadora (CSP) para discar com ele');
    const digits = (s?.voice?.ivr ?? []).map((o) => o.digit);
    if (new Set(digits).size !== digits.length) throw new BadRequestException('Cada tecla da URA só pode aparecer uma vez');
  }

  /** O tronco não pode apontar para o servidor nem tomar o endereço da operadora de outra empresa. */
  private async assertTrunk(tenantId: string, trunk: { host?: string; allowedIps?: string[] }) {
    // Consulta entre empresas de propósito: o endereço do tronco vale para a instalação inteira.
    const others = (await this.repo.find({ where: { type: 'voice', tenantId: Not(tenantId) } }))
      .flatMap((c) => (c.settings?.trunk?.host ? [c.settings.trunk] : []));
    const shared = (await this.repo.manager.count(Tenant)) > 1;
    const problem = await trunkProblem(trunk, others, shared, config.voice.trunkAllow);
    if (problem) throw new BadRequestException(problem);
  }

  /** Configuração de voz atual (para mesclar sem perder os áudios já enviados). */
  private async currentVoice(id: string) {
    return (await this.repo.findOneBy({ id }))?.settings?.voice ?? {};
  }

  private async assertDepartment(tenantId: string, id?: string | null) {
    if (id && !(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Setor padrão inválido');
  }
}
