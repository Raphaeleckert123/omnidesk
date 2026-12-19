import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import { buildAllowList } from '../common/network.js';
import type { AuthUser } from '../common/types.js';
import { ApiKey, User, Webhook, WebhookDelivery } from '../entities/index.js';
import { API_SCOPES, WEBHOOK_EVENTS } from '../entities/integration.entity.js';
import { ApiKeysService } from './api-keys.service.js';
import { newWebhookSecret, webhookUrlError, WebhooksService } from './webhooks.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class ApiKeyDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name: string;
  @IsArray() @ArrayMinSize(1) @IsIn(API_SCOPES as unknown as string[], { each: true }) scopes: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(50, { each: true }) allowedIps?: string[];
  /** Dias de validade (padrão 180; 0 = sem validade). */
  @IsOptional() @IsInt() @Min(0) @Max(1825) expiresInDays?: number;
}

class WebhookDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name: string;
  @Transform(trim) @IsString() @MaxLength(500) url: string;
  @IsArray() @ArrayMinSize(1) @IsIn(WEBHOOK_EVENTS as unknown as string[], { each: true }) events: string[];
  @IsOptional() @IsBoolean() active?: boolean;
}

class WebhookPatchDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) url?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @IsIn(WEBHOOK_EVENTS as unknown as string[], { each: true }) events?: string[];
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Configuração das integrações: chaves da API pública e webhooks de saída. Só administradores. */
@Roles('admin')
@Controller('integrations')
export class IntegrationsController {
  constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly webhooks: WebhooksService,
    private readonly audit: AuditService,
    @InjectRepository(ApiKey) private readonly keys: Repository<ApiKey>,
    @InjectRepository(Webhook) private readonly hooks: Repository<Webhook>,
    @InjectRepository(WebhookDelivery) private readonly deliveries: Repository<WebhookDelivery>,
  ) {}

  @Get('meta')
  meta() {
    return { scopes: API_SCOPES, events: WEBHOOK_EVENTS, openapi: '/api/v1/openapi.json' };
  }

  // ---------------- Chaves de API ----------------

  @Get('api-keys')
  async listKeys(@CurrentUser() user: AuthUser) {
    const rows = await this.keys.find({ where: { tenantId: user.tenantId }, order: { createdAt: 'DESC' } });
    const users = rows.length ? await this.keys.manager.findBy(User, { tenantId: user.tenantId }) : [];
    return rows.map((k) => this.keyView(k, users.find((u) => u.id === k.createdBy)?.name ?? null));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('api-keys')
  async createKey(@CurrentUser() user: AuthUser, @Body() dto: ApiKeyDto, @ClientIp() ip: string) {
    const allowedIps = [...new Set((dto.allowedIps ?? []).map((s) => s.trim()).filter(Boolean))];
    try { buildAllowList(allowedIps.join(' '), 'IPs permitidos'); } catch (e) { throw new BadRequestException((e as Error).message); }
    const { key, row } = await this.apiKeys.create(user.tenantId, user.id, { name: dto.name, scopes: [...new Set(dto.scopes)], allowedIps, expiresInDays: dto.expiresInDays });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'apikey.create', entity: 'api_key', entityId: row.id, ip, meta: { name: row.name, scopes: row.scopes } });
    return { ...this.keyView(row, user.name), key };
  }

  @Delete('api-keys/:id')
  async revokeKey(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    if (!(await this.apiKeys.revoke(user.tenantId, id))) throw new NotFoundException('Chave não encontrada');
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'apikey.revoke', entity: 'api_key', entityId: id, ip });
    return { ok: true };
  }

  private keyView(k: ApiKey, createdByName: string | null) {
    return {
      id: k.id, name: k.name, prefix: k.prefix, scopes: k.scopes, allowedIps: k.allowedIps, createdBy: createdByName,
      createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, revokedAt: k.revokedAt, expiresAt: k.expiresAt,
    };
  }

  // ---------------- Webhooks ----------------

  @Get('webhooks')
  async listHooks(@CurrentUser() user: AuthUser) {
    const rows = await this.hooks.find({ where: { tenantId: user.tenantId }, order: { createdAt: 'ASC' } });
    const stats: { webhookId: string; status: string; n: string }[] = rows.length ? await this.deliveries.query(
      `SELECT "webhookId", status, count(*) AS n FROM webhook_deliveries WHERE "tenantId" = $1 AND "createdAt" > now() - interval '7 days' GROUP BY 1, 2`,
      [user.tenantId]) : [];
    return rows.map((h) => ({
      ...this.hookView(h),
      last7d: Object.fromEntries(stats.filter((s) => s.webhookId === h.id).map((s) => [s.status, Number(s.n)])),
    }));
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('webhooks')
  async createHook(@CurrentUser() user: AuthUser, @Body() dto: WebhookDto, @ClientIp() ip: string) {
    const err = webhookUrlError(dto.url);
    if (err) throw new BadRequestException(err);
    if ((await this.hooks.countBy({ tenantId: user.tenantId })) >= 20) throw new BadRequestException('Limite de 20 webhooks por empresa');
    const secret = newWebhookSecret();
    const h = await this.hooks.save(this.hooks.create({
      tenantId: user.tenantId, createdBy: user.id, name: dto.name, url: dto.url, events: [...new Set(dto.events)], active: dto.active ?? true, secret,
    }));
    this.webhooks.invalidate(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'webhook.create', entity: 'webhook', entityId: h.id, ip, meta: { name: h.name, events: h.events } });
    return { ...this.hookView(h), secret };
  }

  @Patch('webhooks/:id')
  async updateHook(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: WebhookPatchDto, @ClientIp() ip: string) {
    const h = await this.hookOf(user, id);
    if (dto.url !== undefined) {
      const err = webhookUrlError(dto.url);
      if (err) throw new BadRequestException(err);
      h.url = dto.url;
    }
    if (dto.name !== undefined) h.name = dto.name;
    if (dto.events !== undefined) h.events = [...new Set(dto.events)];
    if (dto.active !== undefined) {
      if (dto.active && !h.active) h.failures = 0; // religar zera as falhas seguidas
      h.active = dto.active;
    }
    await this.hooks.save(h);
    this.webhooks.invalidate(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'webhook.update', entity: 'webhook', entityId: h.id, ip, meta: { fields: Object.keys(dto) } });
    return this.hookView(h);
  }

  /** Gera um segredo novo (o anterior para de valer na hora). */
  @Post('webhooks/:id/secret')
  @HttpCode(200)
  async rotate(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    const h = await this.hookOf(user, id);
    h.secret = newWebhookSecret();
    await this.hooks.save(h);
    this.webhooks.invalidate(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'webhook.secret', entity: 'webhook', entityId: h.id, ip });
    return { secret: h.secret };
  }

  @Delete('webhooks/:id')
  async removeHook(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    const h = await this.hookOf(user, id);
    await this.deliveries.delete({ webhookId: h.id });
    await this.hooks.delete({ id: h.id });
    this.webhooks.invalidate(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'webhook.delete', entity: 'webhook', entityId: h.id, ip });
    return { ok: true };
  }

  /** Envia um evento "ping" para testar o endereço e a assinatura. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('webhooks/:id/test')
  @HttpCode(202)
  async test(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const h = await this.hookOf(user, id);
    await this.webhooks.emit(user.tenantId, 'ping', { message: 'Teste do OmniDesk', webhook: { id: h.id, name: h.name } }, h);
    return { ok: true };
  }

  @Get('webhooks/:id/deliveries')
  async listDeliveries(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const h = await this.hookOf(user, id);
    const rows = await this.deliveries.find({ where: { webhookId: h.id }, order: { createdAt: 'DESC' }, take: 50 });
    return rows.map((d) => ({
      id: d.id, event: d.event, status: d.status, attempts: d.attempts, lastStatus: d.lastStatus, lastError: d.lastError,
      durationMs: d.durationMs, createdAt: d.createdAt, deliveredAt: d.deliveredAt, nextAttemptAt: d.status === 'pending' ? d.nextAttemptAt : null, payload: d.payload,
    }));
  }

  @Post('webhooks/:id/deliveries/:deliveryId/retry')
  @HttpCode(202)
  async retry(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('deliveryId', ParseUUIDPipe) deliveryId: string) {
    await this.hookOf(user, id);
    if (!(await this.webhooks.retry(user.tenantId, deliveryId))) throw new NotFoundException('Entrega não encontrada');
    return { ok: true };
  }

  private async hookOf(user: AuthUser, id: string) {
    const h = await this.hooks.findOneBy({ id, tenantId: user.tenantId });
    if (!h) throw new NotFoundException('Webhook não encontrado');
    return h;
  }

  private hookView(h: Webhook) {
    return {
      id: h.id, name: h.name, url: h.url, events: h.events, active: h.active, failures: h.failures,
      lastStatus: h.lastStatus, lastError: h.lastError, lastDeliveryAt: h.lastDeliveryAt, createdAt: h.createdAt,
    };
  }
}
