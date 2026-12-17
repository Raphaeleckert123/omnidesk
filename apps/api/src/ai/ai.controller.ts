import {
  BadGatewayException, BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpException, HttpStatus, Param, ParseUUIDPipe,
  Patch, Post, Put, Query, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { encrypt } from '../common/crypto.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { Tenant } from '../entities/index.js';
import { aiSettingsOf, PROVIDERS, type AiProviderId } from './ai-config.js';
import { AiService } from './ai.service.js';
import { KnowledgeService } from './knowledge.service.js';
import { TranscriptionService } from './transcription.service.js';
import { AiError } from './providers.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class AiSettingsDto {
  @IsBoolean() enabled: boolean;
  @IsIn(Object.keys(PROVIDERS)) provider: AiProviderId;
  @Transform(trim) @IsString() @Matches(/^[\w.:/@-]{1,120}$/, { message: 'Nome de modelo inválido' }) model: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) baseUrl?: string | null;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(60) assistantName: string;
  @IsString() @MaxLength(4000) instructions: string;
  @IsBoolean() autoClassify: boolean;
  @IsBoolean() autoSummary: boolean;
  @IsBoolean() maskSensitive: boolean;
  @IsInt() @Min(0) @Max(1_000_000_000_000) monthlyTokenLimit: number;
  @IsOptional() @IsBoolean() autoReview?: boolean;
  @IsOptional() @IsBoolean() reviewVisibleToAgent?: boolean;
  @IsOptional() @IsString() @MaxLength(4000) reviewGuidelines?: string;
  /** Ausente = mantém a chave salva; vazio = remove. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) apiKey?: string;
}

class QuestionDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(2000) question: string;
  /** Testa o assistente como ele está configurado neste canal. */
  @IsOptional() @IsUUID() channelId?: string;
}

class ArticleDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(160) title: string;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(20000) content: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class UpdateArticleDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(160) title?: string;
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(20000) content?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class AnalyzeDto {
  @IsIn(['classify', 'summary']) mode: 'classify' | 'summary';
}

/** Converte erros da IA em respostas HTTP compreensíveis para o painel. */
export function httpError(err: unknown): never {
  if (!(err instanceof AiError)) throw err;
  switch (err.code) {
    case 'not_configured': throw new BadRequestException(err.message);
    case 'budget': throw new HttpException(err.message, HttpStatus.TOO_MANY_REQUESTS);
    case 'refused': case 'invalid_output': throw new UnprocessableEntityException(err.message);
    default: throw new BadGatewayException(err.message);
  }
}

function validBaseUrl(provider: AiProviderId, raw: string | null | undefined): string | null {
  // Claude (SDK oficial) e provedores conhecidos têm endereço fixo; só "local" e "custom" usam o informado.
  if (PROVIDERS[provider].kind === 'anthropic' || PROVIDERS[provider].baseUrl) return null;
  if (!raw) throw new BadRequestException('Informe o endereço da API (ex.: http://ollama:11434/v1)');
  let u: URL;
  try { u = new URL(raw); } catch { throw new BadRequestException('Endereço da API inválido'); }
  if (u.username || u.password) throw new BadRequestException('Não coloque usuário ou senha no endereço');
  if (u.protocol !== 'https:' && !(provider === 'local' && u.protocol === 'http:')) {
    throw new BadRequestException(provider === 'local' ? 'Use http:// ou https://' : 'Use https:// para APIs externas');
  }
  return u.toString().replace(/\/+$/, '');
}

@Controller()
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly knowledge: KnowledgeService,
    private readonly conversations: ConversationsService,
    private readonly audit: AuditService,
    private readonly transcription: TranscriptionService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
  ) {}

  // ================= Configuração (administrador) =================

  @Roles('admin')
  @Get('ai/providers')
  providers() {
    return Object.values(PROVIDERS).map(({ id, label, models, needsKey, hint, baseUrl }) => ({ id, label, models, needsKey, hint, fixedUrl: !!baseUrl }));
  }

  @Roles('admin')
  @Get('settings/ai')
  async getSettings(@CurrentUser() user: AuthUser) {
    const tenant = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const ai = aiSettingsOf(tenant.settings?.ai);
    const { apiKeyEnc, ...safe } = ai;
    return {
      ...safe,
      hasOwnKey: !!apiKeyEnc,
      // Claude pode usar a chave do servidor (quem hospeda o OmniDesk) quando a empresa não tem chave própria.
      platformKeyAvailable: !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
      configured: this.ai.configured(ai),
      usage: await this.ai.monthUsage(user.tenantId),
    };
  }

  @Roles('admin')
  @Put('settings/ai')
  async putSettings(@CurrentUser() user: AuthUser, @Body() dto: AiSettingsDto, @ClientIp() ip: string) {
    const tenant = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const current = aiSettingsOf(tenant.settings?.ai);
    const { apiKey, ...rest } = dto;
    const providerChanged = rest.provider !== current.provider;
    let apiKeyEnc = current.apiKeyEnc ?? null;
    if (apiKey !== undefined) apiKeyEnc = apiKey ? encrypt(apiKey) : null;
    else if (providerChanged) apiKeyEnc = null; // chave de um provedor não serve para outro
    const next = { ...current, ...rest, baseUrl: validBaseUrl(rest.provider, rest.baseUrl), apiKeyEnc };
    await this.tenants.update(user.tenantId, { settings: { ...tenant.settings, ai: next } });
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'settings.ai', ip,
      meta: { enabled: next.enabled, provider: next.provider, model: next.model, key: apiKey === undefined ? 'mantida' : apiKey ? 'alterada' : 'removida' },
    });
    return this.getSettings(user);
  }

  /** Testa o assistente com uma pergunta (usa a base de conhecimento; não grava conversa). */
  @Roles('admin')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('ai/test')
  @HttpCode(200)
  async test(@CurrentUser() user: AuthUser, @Body() dto: QuestionDto) {
    try { return await this.ai.playground(user.tenantId, dto.question, dto.channelId); } catch (err) { httpError(err); }
  }

  /** Para o painel saber se mostra os botões de IA (qualquer perfil; não expõe configuração). */
  /** Com ?channelId=, já com a configuração do canal (IA desligada ou copiloto desligado nele). */
  @Get('ai/status')
  async status(@CurrentUser() user: AuthUser, @Query('channelId') channelId?: string) {
    const id = channelId && /^[0-9a-f-]{36}$/i.test(channelId) ? channelId : null;
    const { ai } = await this.ai.settingsOf(user.tenantId, id);
    const enabled = ai.enabled && this.ai.configured(ai);
    const t = await this.transcription.settingsOf(user.tenantId);
    const transcription = t.enabled && this.transcription.configured(t, !!(await this.transcription.keyOf(user.tenantId, t)));
    return { enabled, copilot: enabled && ai.copilot, transcription };
  }

  // ================= Base de conhecimento =================

  @Roles('admin', 'supervisor')
  @Get('knowledge')
  list(@CurrentUser() user: AuthUser) {
    return this.knowledge.list(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Post('knowledge')
  async create(@CurrentUser() user: AuthUser, @Body() dto: ArticleDto, @ClientIp() ip: string) {
    const a = await this.knowledge.save(user.tenantId, dto);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'knowledge.create', entity: 'knowledge', entityId: a.id, ip });
    return a;
  }

  @Roles('admin', 'supervisor')
  @Patch('knowledge/:id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateArticleDto, @ClientIp() ip: string) {
    const cur = await this.knowledge.get(user.tenantId, id);
    const a = await this.knowledge.save(user.tenantId, { title: dto.title ?? cur.title, content: dto.content ?? cur.content, active: dto.active ?? cur.active }, id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'knowledge.update', entity: 'knowledge', entityId: id, ip });
    return a;
  }

  @Roles('admin', 'supervisor')
  @Delete('knowledge/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    await this.knowledge.remove(user.tenantId, id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'knowledge.delete', entity: 'knowledge', entityId: id, ip });
  }

  /** Mostra quais artigos a IA encontraria para um texto (ajuda a escrever bons artigos). */
  @Roles('admin', 'supervisor')
  @Post('knowledge/search')
  @HttpCode(200)
  async search(@CurrentUser() user: AuthUser, @Body() dto: QuestionDto) {
    return (await this.knowledge.search(user.tenantId, dto.question, 5)).map(({ id, title, rank }) => ({ id, title, rank }));
  }

  // ================= Copiloto do atendente =================

  /** Sugere a próxima resposta. O atendente revisa e envia (a IA nunca envia sozinha por aqui). */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('conversations/:id/ai/suggest')
  @HttpCode(200)
  async suggest(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const conv = await this.conversations.findAccessible(user, id);
    try { return await this.ai.suggest(conv, user.name); } catch (err) { httpError(err); }
  }

  /** Classifica ou resume a conversa sob demanda. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('conversations/:id/ai/analyze')
  @HttpCode(200)
  async analyze(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AnalyzeDto) {
    const conv = await this.conversations.findAccessible(user, id);
    try { return await this.ai.analyze(conv, dto.mode); } catch (err) { httpError(err); }
  }
}
