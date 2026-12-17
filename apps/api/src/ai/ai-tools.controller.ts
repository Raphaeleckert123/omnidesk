import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { encrypt } from '../common/crypto.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { protocolOf } from '../conversations/conversation-view.js';
import { REVIEW_CRITERIA } from '../entities/conversation-review.entity.js';
import { ConversationReview, Media, Tenant, User } from '../entities/index.js';
import type { TranscriptionSettings } from '../entities/tenant.entity.js';
import { aiSettingsOf } from './ai-config.js';
import { httpError } from './ai.controller.js';
import { AiService, CRITERIA_LABEL, REWRITE_MODES, type RewriteMode } from './ai.service.js';
import { transcriptionOf, TRANSCRIPTION_PROVIDERS } from './transcription.js';
import { TranscriptionService } from './transcription.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class TranscriptionDto {
  @IsBoolean() enabled: boolean;
  @IsIn(Object.keys(TRANSCRIPTION_PROVIDERS)) provider: TranscriptionSettings['provider'];
  @Transform(trim) @IsString() @Matches(/^[\w.:/@-]{1,120}$/, { message: 'Nome de modelo inválido' }) model: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) baseUrl?: string | null;
  @Transform(trim) @IsString() @Matches(/^([a-z]{2,3})?$/, { message: 'Idioma: código de 2 letras (ex.: pt) ou vazio para detectar' }) language: string;
  @IsBoolean() autoAudio: boolean;
  @IsBoolean() autoCalls: boolean;
  @IsInt() @Min(0) @Max(10_000_000) monthlyMinutes: number;
  /** Ausente = mantém; vazio = remove. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) apiKey?: string;
}

class RewriteDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(4000) text: string;
  @IsIn(Object.keys(REWRITE_MODES)) mode: RewriteMode;
  @IsOptional() @IsUUID() conversationId?: string;
}

function transcriptionUrl(provider: TranscriptionSettings['provider'], raw: string | null | undefined): string | null {
  if (TRANSCRIPTION_PROVIDERS[provider].baseUrl) return null;
  if (!raw) throw new BadRequestException('Informe o endereço do servidor de transcrição (ex.: http://whisper:8000/v1)');
  let u: URL;
  try { u = new URL(raw); } catch { throw new BadRequestException('Endereço de transcrição inválido'); }
  if (u.username || u.password) throw new BadRequestException('Não coloque usuário ou senha no endereço');
  if (u.protocol !== 'https:' && !(provider === 'local' && u.protocol === 'http:')) throw new BadRequestException(provider === 'local' ? 'Use http:// ou https://' : 'Use https:// para APIs externas');
  return u.toString().replace(/\/+$/, '');
}

const days = (raw?: string) => Math.min(Math.max(Number.parseInt(raw ?? '30', 10) || 30, 1), 365);

/** Transcrição, avaliação do atendente, melhoria de escrita e painel de qualidade. */
@Controller()
export class AiToolsController {
  constructor(
    private readonly ai: AiService,
    private readonly transcription: TranscriptionService,
    private readonly conversations: ConversationsService,
    private readonly audit: AuditService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(Media) private readonly medias: Repository<Media>,
    @InjectRepository(ConversationReview) private readonly reviews: Repository<ConversationReview>,
  ) {}

  // ================= Transcrição =================

  @Roles('admin')
  @Get('ai/transcription/providers')
  providers() {
    return Object.values(TRANSCRIPTION_PROVIDERS).map(({ id, label, models, needsKey, hint, baseUrl }) => ({ id, label, models, needsKey, hint, fixedUrl: !!baseUrl }));
  }

  @Roles('admin')
  @Get('settings/transcription')
  async getTranscription(@CurrentUser() user: AuthUser) {
    const s = await this.transcription.settingsOf(user.tenantId);
    const key = await this.transcription.keyOf(user.tenantId, s);
    const { apiKeyEnc, ...safe } = s;
    return {
      ...safe, hasOwnKey: !!apiKeyEnc, usesAiKey: !apiKeyEnc && !!key,
      configured: this.transcription.configured(s, !!key), usage: await this.transcription.monthUsage(user.tenantId),
    };
  }

  @Roles('admin')
  @Put('settings/transcription')
  async putTranscription(@CurrentUser() user: AuthUser, @Body() dto: TranscriptionDto, @ClientIp() ip: string) {
    const tenant = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const current = transcriptionOf(tenant.settings?.transcription);
    const { apiKey, ...rest } = dto;
    let apiKeyEnc = current.apiKeyEnc ?? null;
    if (apiKey !== undefined) apiKeyEnc = apiKey ? encrypt(apiKey) : null;
    else if (rest.provider !== current.provider) apiKeyEnc = null;
    const next: TranscriptionSettings = { ...current, ...rest, baseUrl: transcriptionUrl(rest.provider, rest.baseUrl), apiKeyEnc };
    await this.tenants.update(user.tenantId, { settings: { ...tenant.settings, transcription: next } });
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'settings.transcription', ip,
      meta: { enabled: next.enabled, provider: next.provider, model: next.model, key: apiKey === undefined ? 'mantida' : apiKey ? 'alterada' : 'removida' },
    });
    return this.getTranscription(user);
  }

  /** Transcreve (ou tenta de novo) um áudio da conversa. O resultado chega pelo evento message_update. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('conversations/:id/media/:mediaId/transcribe')
  @HttpCode(202)
  async transcribe(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('mediaId', ParseUUIDPipe) mediaId: string) {
    const conv = await this.conversations.findAccessible(user, id);
    const m = await this.medias.findOneBy({ id: mediaId, conversationId: conv.id, tenantId: user.tenantId });
    if (!m) throw new NotFoundException('Áudio não encontrado');
    const s = await this.transcription.settingsOf(user.tenantId);
    if (!s.enabled || !this.transcription.configured(s, !!(await this.transcription.keyOf(user.tenantId, s)))) {
      throw new BadRequestException('A transcrição está desligada. Configure em Inteligência artificial.');
    }
    const queued = await this.transcription.enqueue(m.id);
    if (!queued && m.transcriptStatus !== 'pending') throw new BadRequestException(m.transcriptStatus === 'done' ? 'Este áudio já foi transcrito' : 'Este anexo não é um áudio');
    return { status: 'pending' };
  }

  // ================= Avaliação do atendente =================

  /** Supervisores veem todas; o atendente vê as dos próprios atendimentos (se a empresa permitir). */
  @Get('conversations/:id/review')
  async getReview(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const conv = await this.conversations.findAccessible(user, id);
    const r = await this.reviews.findOneBy({ conversationId: conv.id, tenantId: user.tenantId });
    if (!r) return null;
    if (!isSupervisor(user)) {
      const ai = aiSettingsOf((await this.tenants.findOneByOrFail({ id: user.tenantId })).settings?.ai);
      if (r.agentUserId !== user.id || ai.reviewVisibleToAgent === false) return null;
    }
    return this.present(r);
  }

  @Roles('admin', 'supervisor')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('conversations/:id/ai/review')
  @HttpCode(200)
  async review(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const conv = await this.conversations.findAccessible(user, id);
    try { return this.present(await this.ai.review(conv)); } catch (err) { httpError(err); }
  }

  // ================= Melhorar escrita =================

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('ai/rewrite')
  @HttpCode(200)
  async rewrite(@CurrentUser() user: AuthUser, @Body() dto: RewriteDto) {
    const channelId = dto.conversationId ? (await this.conversations.findAccessible(user, dto.conversationId)).channelId : null;
    try { return { text: await this.ai.rewrite(user.tenantId, channelId, dto.text, dto.mode) }; } catch (err) { httpError(err); }
  }

  // ================= Painel de qualidade =================

  @Roles('admin', 'supervisor')
  @Get('quality/summary')
  async summary(@CurrentUser() user: AuthUser, @Query('days') daysRaw?: string) {
    const d = days(daysRaw);
    const since = new Date(Date.now() - d * 86_400_000);
    const avgCols = REVIEW_CRITERIA.map((k) => `AVG((r.scores->>'${k}')::numeric) AS "${k}"`).join(', ');
    const rows = await this.reviews.query(
      `SELECT u.id, u.name, COUNT(*) AS n, AVG(r.score) AS score, ${avgCols},
              COUNT(*) FILTER (WHERE r.score < 50) AS low
         FROM conversation_reviews r JOIN users u ON u.id = r."agentUserId"
        WHERE r."tenantId" = $1 AND r."createdAt" >= $2
        GROUP BY u.id, u.name ORDER BY AVG(r.score) DESC, u.name`,
      [user.tenantId, since],
    );
    const [all] = await this.reviews.query(
      `SELECT COUNT(*) AS n, AVG(score) AS score, ${avgCols.replace(/r\.scores/g, 'scores')} FROM conversation_reviews WHERE "tenantId" = $1 AND "createdAt" >= $2`,
      [user.tenantId, since],
    );
    const num = (v: unknown, p = 1) => (v == null ? null : Math.round(Number(v) * 10 ** p) / 10 ** p);
    const crit = (r: any) => Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, num(r[k])]));
    return {
      days: d, criteria: REVIEW_CRITERIA.map((k) => ({ key: k, label: CRITERIA_LABEL[k] })),
      total: { reviews: Number(all.n), score: num(all.score, 0), criteria: crit(all) },
      agents: rows.map((r: any) => ({ id: r.id, name: r.name, reviews: Number(r.n), score: num(r.score, 0), low: Number(r.low), criteria: crit(r) })),
    };
  }

  /** Avaliações recentes (todas, por atendente ou só as notas baixas). O atendente pode listar as próprias. */
  @Get('quality/reviews')
  async list(@CurrentUser() user: AuthUser, @Query('agentId') agentId?: string, @Query('days') daysRaw?: string, @Query('low') low?: string) {
    const tenant = await this.tenants.findOneByOrFail({ id: user.tenantId });
    if (!isSupervisor(user)) {
      if (aiSettingsOf(tenant.settings?.ai).reviewVisibleToAgent === false) throw new ForbiddenException('As avaliações não estão liberadas para atendentes');
      agentId = user.id;
    }
    const qb = this.reviews.createQueryBuilder('r')
      .where('r.tenantId = :t AND r.createdAt >= :since', { t: user.tenantId, since: new Date(Date.now() - days(daysRaw) * 86_400_000) })
      .orderBy('r.createdAt', 'DESC').take(100);
    if (agentId && /^[0-9a-f-]{36}$/i.test(agentId)) qb.andWhere('r.agentUserId = :a', { a: agentId });
    if (low === 'true') qb.andWhere('r.score < 50');
    const rows = await qb.getMany();
    const users = rows.length ? await this.reviews.manager.findBy(User, rows.map((r) => ({ id: r.agentUserId }))) : [];
    const protocols = rows.length
      ? new Map<string, string>((await this.reviews.query(`SELECT id, number, "createdAt" FROM conversations WHERE id = ANY($1)`, [rows.map((r) => r.conversationId)])).map((c: any) => [c.id, protocolOf(c)]))
      : new Map<string, string>();
    return rows.map((r) => ({ ...this.present(r), agentName: users.find((u) => u.id === r.agentUserId)?.name ?? '', protocol: protocols.get(r.conversationId) ?? null }));
  }

  private present(r: ConversationReview) {
    return {
      id: r.id, conversationId: r.conversationId, agentUserId: r.agentUserId, score: r.score, scores: r.scores, timing: r.timing,
      details: r.details, model: r.model, createdAt: r.createdAt,
      criteria: REVIEW_CRITERIA.map((k) => ({ key: k, label: CRITERIA_LABEL[k], score: r.scores[k], comment: r.details.comments?.[k] ?? '' })),
    };
  }
}
