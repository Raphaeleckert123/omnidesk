import { sel } from '../common/types.js';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsHexColor, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt, randomToken } from '../common/crypto.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel, Department, Flow } from '../entities/index.js';
import type { ChannelType } from '../entities/channel.entity.js';
import { Throttle } from '@nestjs/throttler';
import { EmbeddedSignupService } from '../whatsapp/embedded-signup.service.js';
import { WhatsAppClient, type WhatsAppSecrets } from '../whatsapp/whatsapp.client.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class SettingsDto {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000) greeting?: string;
  @IsOptional() @IsBoolean() departmentMenu?: boolean;
  @IsOptional() @IsUUID() defaultDepartmentId?: string | null;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) phoneNumberId?: string;
  @IsOptional() @IsHexColor() color?: string;
  @IsOptional() @IsUUID() flowId?: string | null;
  @IsOptional() @Transform(trim) @Matches(/^\d{0,30}$/, { message: 'WABA ID deve conter só números' }) wabaId?: string;
}

class SecretsDto {
  @IsOptional() @IsString() @MaxLength(1000) accessToken?: string;
  @IsOptional() @IsString() @MaxLength(200) appSecret?: string;
  @IsOptional() @IsString() @MaxLength(200) verifyToken?: string;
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
  @IsIn(['webchat', 'whatsapp']) type: ChannelType;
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
    private readonly signup: EmbeddedSignupService,
  ) {}

  /** O painel usa para mostrar (ou não) o botão "Conectar com o Facebook". */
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
      where: { id: channelId },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets', 'createdAt'),
    });
    return { channel: this.present(ch), warnings };
  }

  /** Refaz as etapas da conexão rápida que falharam (webhook ou registro do número). */
  @Post(':id/whatsapp/retry-setup')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async retrySetup(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RetrySetupDto, @ClientIp() ip: string) {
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
    const secrets = dto.type === 'whatsapp' ? { verifyToken: randomToken(18), ...this.clean(dto.secrets) } : null;
    const ch = await this.repo.save(this.repo.create({
      tenantId: user.tenantId, type: dto.type, name: dto.name, publicKey: randomToken(24),
      settings: dto.settings ?? {}, secrets: secrets ? encrypt(JSON.stringify(secrets)) : null,
    }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'channel.create', entity: 'channel', entityId: ch.id, meta: { type: dto.type }, ip });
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

    if (dto.name !== undefined) ch.name = dto.name;
    if (dto.active !== undefined) ch.active = dto.active;
    if (dto.settings) ch.settings = { ...ch.settings, ...dto.settings };
    if (dto.secrets && ch.type === 'whatsapp') {
      const current: WhatsAppSecrets = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      ch.secrets = encrypt(JSON.stringify({ ...current, ...this.clean(dto.secrets) }));
    }
    await this.repo.save(ch);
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
      hasAppSecret: !!secrets.appSecret || (c.settings?.onboarding === 'embedded' && !!config.meta.appSecret),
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

  private async assertDepartment(tenantId: string, id?: string | null) {
    if (id && !(await this.departments.existsBy({ id, tenantId }))) throw new BadRequestException('Setor padrão inválido');
  }
}
