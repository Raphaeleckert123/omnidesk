import { sel } from '../common/types.js';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsHexColor, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt, randomToken } from '../common/crypto.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel, Department, Flow } from '../entities/index.js';
import type { ChannelType } from '../entities/channel.entity.js';
import { WhatsAppClient, type WhatsAppSecrets } from '../whatsapp/whatsapp.client.js';
import { AsteriskConfigService, isIpOrCidr, SAFE_CONF_VALUE } from '../voice/asterisk-config.service.js';
import { PROMPTS } from '../voice/prompts.js';

/** Cópia sem as chaves undefined (campos opcionais não enviados). */
const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// Tudo que vai para a configuração do Asterisk passa por SAFE_CONF_VALUE (sem espaço, ';', '[', ']', aspas ou '#'):
// impede que um valor digitado no painel injete linhas na configuração do PABX.
const CONF_MSG = 'Use só letras, números e . - _ @ : + (sem espaços, ponto e vírgula ou colchetes)';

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
  @IsOptional() @Transform(trim) @Matches(/^\+?\d{8,15}$/, { message: 'Número de saída: só dígitos, com DDI e DDD' }) fromNumber?: string;
}

class IvrOptionDto {
  @Matches(/^[0-9]$/, { message: 'Tecla da URA: um dígito de 0 a 9' }) digit: string;
  @IsUUID() departmentId: string;
  @IsOptional() @IsInt() @Min(0) @Max(9) priority?: number;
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
  @IsOptional() @IsIn(['nobody', 'supervisors', 'everyone']) manualDial?: 'nobody' | 'supervisors' | 'everyone';
  @IsOptional() @IsIn(['e164', 'ddd', 'zero_ddd', 'csp']) dialFormat?: 'e164' | 'ddd' | 'zero_ddd' | 'csp';
  @IsOptional() @Matches(/^\d{2}$/, { message: 'Código da operadora (CSP): dois dígitos' }) csp?: string;
  @IsOptional() @IsBoolean() onlyBusinessHours?: boolean;
}

class VoiceDto {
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
}

class SecretsDto {
  @IsOptional() @IsString() @MaxLength(1000) accessToken?: string;
  @IsOptional() @IsString() @MaxLength(200) appSecret?: string;
  @IsOptional() @IsString() @MaxLength(200) verifyToken?: string;
  @IsOptional() @IsString() @Matches(SAFE_CONF_VALUE, { message: `Senha SIP: ${CONF_MSG}` }) sipPassword?: string;
}

class CreateChannelDto {
  @IsIn(['webchat', 'whatsapp', 'voice']) type: ChannelType;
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
    private readonly whatsapp: WhatsAppClient,
    private readonly asterisk: AsteriskConfigService,
  ) {}

  /** Templates aprovados do WhatsApp. Liberado para todos os perfis (atendentes usam no painel). */
  @Roles('admin', 'supervisor', 'agent')
  @Get(':id/templates')
  async templates(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('fresh') fresh?: string) {
    const ch = await this.repo.findOneBy({ id, tenantId: user.tenantId, type: 'whatsapp' });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    return this.whatsapp.listTemplates(id, fresh === 'true');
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
    const secrets = dto.type === 'whatsapp' ? { verifyToken: randomToken(18), ...this.clean(dto.secrets) }
      : dto.type === 'voice' ? { ...this.clean({ sipPassword: dto.secrets?.sipPassword }) } : null;
    const ch = await this.repo.save(this.repo.create({
      tenantId: user.tenantId, type: dto.type, name: dto.name, publicKey: randomToken(24),
      settings: dto.settings ?? {}, secrets: secrets ? encrypt(JSON.stringify(secrets)) : null,
    }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'channel.create', entity: 'channel', entityId: ch.id, meta: { type: dto.type }, ip });
    if (ch.type === 'voice') void this.asterisk.sync();
    return this.present(ch);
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

    if (dto.name !== undefined) ch.name = dto.name;
    if (dto.active !== undefined) ch.active = dto.active;
    // Só o que veio no pedido: campos não enviados chegam como undefined no DTO e apagariam o que está salvo
    // (ex.: salvar só a URA apagava a operadora).
    if (dto.settings) ch.settings = { ...ch.settings, ...defined(dto.settings) };
    if (dto.secrets && ch.type === 'whatsapp') {
      const current: WhatsAppSecrets = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      const { sipPassword: _ignored, ...wa } = this.clean(dto.secrets);
      ch.secrets = encrypt(JSON.stringify({ ...current, ...wa }));
    }
    if (dto.secrets?.sipPassword && ch.type === 'voice') {
      const current = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      ch.secrets = encrypt(JSON.stringify({ ...current, sipPassword: dto.secrets.sipPassword }));
    }
    if (dto.settings?.voice) ch.settings.voice = { ...(await this.currentVoice(id)), ...defined(dto.settings.voice) };
    await this.repo.save(ch);
    if (ch.type === 'voice') void this.asterisk.sync();
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'channel.update', entity: 'channel', entityId: id,
      meta: { name: dto.name, active: dto.active, settings: dto.settings, secretsChanged: !!dto.secrets }, ip,
    });
    return this.present(ch);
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
    return {
      ...base,
      webhookUrl: `${config.publicApiUrl}/api/webhooks/whatsapp/${c.publicKey}`,
      verifyToken: secrets.verifyToken,
      hasAccessToken: !!secrets.accessToken,
      hasAppSecret: !!secrets.appSecret,
    };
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
    if (s?.trunk?.srtp && s.trunk.transport !== 'tls') throw new BadRequestException('Áudio cifrado (SRTP) exige o transporte TLS');
    if (s?.trunk?.allowedIps?.some((ip) => !isIpOrCidr(ip))) throw new BadRequestException('IPs da operadora: informe IPs ou faixas válidas (ex.: 200.0.0.10 ou 200.0.0.0/24)');
    if (s?.voice?.outbound?.dialFormat === 'csp' && !s.voice.outbound.csp) throw new BadRequestException('Informe o código da operadora (CSP) para discar com ele');
    const digits = (s?.voice?.ivr ?? []).map((o) => o.digit);
    if (new Set(digits).size !== digits.length) throw new BadRequestException('Cada tecla da URA só pode aparecer uma vez');
  }

  /** Configuração de voz atual (para mesclar sem perder os áudios já enviados). */
  private async currentVoice(id: string) {
    return (await this.repo.findOneBy({ id }))?.settings?.voice ?? {};
  }

  private async assertDepartment(tenantId: string, id?: string | null) {
    if (id && !(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Setor padrão inválido');
  }
}
