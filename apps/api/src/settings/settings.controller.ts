import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { FloodGuardService, floodOf } from '../security/flood-guard.service.js';
import { inboundOf, normalizeDomain } from '../security/inbound-guard.service.js';
import { queueOf } from './queue-settings.js';
import { csatOf } from '../conversations/csat.js';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { DEFAULT_BUSINESS_HOURS, isOpen, isValidTimezone } from '../common/business-hours.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { Tenant } from '../entities/index.js';
import type { TimeRange } from '../entities/tenant.entity.js';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

class BusinessHoursDto {
  @IsBoolean() enabled: boolean;
  @IsString() @MaxLength(60) timezone: string;
  @IsObject() days: Record<string, TimeRange[]>;
  @IsArray() @ArrayMaxSize(200) @Matches(/^\d{4}-\d{2}-\d{2}$/, { each: true }) holidays: string[];
  @IsString() @MaxLength(1000) offHoursMessage: string;
}

class UpdateHoursDto {
  @ValidateNested() @Type(() => BusinessHoursDto) businessHours: BusinessHoursDto;
}

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class CsatDto {
  @IsBoolean() enabled: boolean;
  @Transform(trim) @IsString() @MinLength(5) @MaxLength(500) question: string;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(500) thanks: string;
  @IsBoolean() askComment: boolean;
  @Transform(trim) @IsString() @MinLength(5) @MaxLength(500) commentQuestion: string;
  @IsInt() @Min(1) @Max(72) validHours: number;
}

class QueueDto {
  @IsIn(['block', 'off']) pullMode: 'block' | 'off';
  @IsInt() @Min(0) @Max(50) pullExtra: number;
  @IsBoolean() supervisorsExempt: boolean;
  @IsBoolean() demandEnabled: boolean;
  @IsInt() @Min(1) @Max(10000) demandAbove: number;
  @IsString() @MaxLength(600) demandMessage: string;
}

class InboundDto {
  @IsInt() @Min(1) @Max(16) maxMB: number;
  @IsInt() @Min(0) @Max(1000) perMinute: number;
  @IsInt() @Min(0) @Max(100000) dailyMB: number;
  @IsArray() @IsIn(['image', 'audio', 'video', 'document'], { each: true }) allow: Array<'image' | 'audio' | 'video' | 'document'>;
  @IsIn(['off', 'whitelist']) linksMode: 'off' | 'whitelist';
  @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) @MaxLength(253, { each: true }) domains: string[];
}

class FloodDto {
  @IsBoolean() enabled: boolean;
  @IsInt() @Min(0) @Max(10000) perContactPerMin: number;
  @IsInt() @Min(0) @Max(100000) newPerMin: number;
  @IsInt() @Min(1) @Max(1440) containMin: number;
  @IsString() @MaxLength(600) notice: string;
}

class ReleaseDto {
  @IsString() @MaxLength(40) channelId: string;
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly audit: AuditService, @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>, private readonly flood: FloodGuardService) {}

  /** Qualquer usuário pode consultar (o painel mostra se está dentro do horário). */
  @Get('business-hours')
  async get(@CurrentUser() user: AuthUser) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const hours = t.settings?.businessHours ?? DEFAULT_BUSINESS_HOURS;
    return { businessHours: hours, openNow: isOpen(hours) };
  }

  @Roles('admin')
  @Put('business-hours')
  async update(@CurrentUser() user: AuthUser, @Body() dto: UpdateHoursDto, @ClientIp() ip: string) {
    const h = dto.businessHours;
    if (!isValidTimezone(h.timezone)) throw new BadRequestException('Fuso horário inválido');
    const days: Record<string, TimeRange[]> = {};
    for (const d of ['0', '1', '2', '3', '4', '5', '6']) {
      const ranges = h.days[d] ?? [];
      if (!Array.isArray(ranges) || ranges.length > 6) throw new BadRequestException('Intervalos inválidos');
      for (const r of ranges) {
        if (!HHMM.test(r?.start) || !HHMM.test(r?.end) || r.start >= r.end) {
          throw new BadRequestException('Cada intervalo precisa de início e fim no formato HH:MM, com o início antes do fim');
        }
      }
      days[d] = ranges.map((r) => ({ start: r.start, end: r.end }));
    }
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    t.settings = { ...t.settings, businessHours: { ...h, days, holidays: [...new Set(h.holidays)].sort() } };
    await this.tenants.save(t);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.business_hours', ip });
    return { businessHours: t.settings.businessHours, openNow: isOpen(t.settings.businessHours) };
  }

  @Roles('admin', 'supervisor')
  @Get('csat')
  async getCsat(@CurrentUser() user: AuthUser) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    return csatOf(t.settings);
  }

  @Roles('admin')
  @Put('csat')
  async putCsat(@CurrentUser() user: AuthUser, @Body() dto: CsatDto, @ClientIp() ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const csat = { enabled: dto.enabled, question: dto.question, thanks: dto.thanks, askComment: dto.askComment, commentQuestion: dto.commentQuestion, validHours: dto.validHours };
    await this.tenants.update(user.tenantId, { settings: { ...t.settings, csat } });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.csat', ip, meta: { enabled: csat.enabled } });
    return csat;
  }

  @Get('queue')
  async getQueue(@CurrentUser() user: AuthUser) {
    return queueOf((await this.tenants.findOneByOrFail({ id: user.tenantId })).settings);
  }

  @Roles('admin')
  @Put('queue')
  async putQueue(@CurrentUser() user: AuthUser, @Body() dto: QueueDto, @ClientIp() ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const queue = queueOf({ queue: { pullMode: dto.pullMode, pullExtra: dto.pullExtra, supervisorsExempt: dto.supervisorsExempt, highDemand: { enabled: dto.demandEnabled, queueAbove: dto.demandAbove, message: dto.demandMessage } } });
    await this.tenants.update(user.tenantId, { settings: { ...t.settings, queue } });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.queue', ip, meta: { ...queue } });
    return queue;
  }

  @Roles('admin', 'supervisor')
  @Get('inbound')
  async getInbound(@CurrentUser() user: AuthUser) {
    return inboundOf((await this.tenants.findOneByOrFail({ id: user.tenantId })).settings);
  }

  @Roles('admin')
  @Put('inbound')
  async putInbound(@CurrentUser() user: AuthUser, @Body() dto: InboundDto, @ClientIp() ip: string) {
    const bad = dto.domains.filter((d) => !normalizeDomain(d));
    if (bad.length) throw new BadRequestException(`Domínio inválido: ${bad.slice(0, 3).join(', ')}`);
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const inbound = inboundOf({ inbound: { files: { maxMB: dto.maxMB, perMinute: dto.perMinute, dailyMB: dto.dailyMB, allow: dto.allow }, links: { mode: dto.linksMode, domains: dto.domains } } });
    await this.tenants.update(user.tenantId, { settings: { ...t.settings, inbound } });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.inbound', ip, meta: { linksMode: inbound.links.mode, domains: inbound.links.domains.length, maxMB: inbound.files.maxMB } });
    return inbound;
  }

  @Roles('admin', 'supervisor')
  @Get('flood')
  floodStatus(@CurrentUser() user: AuthUser) { return this.flood.status(user.tenantId); }

  @Roles('admin')
  @Put('flood')
  async putFlood(@CurrentUser() user: AuthUser, @Body() dto: FloodDto, @ClientIp() ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const flood = floodOf({ flood: dto });
    await this.tenants.update(user.tenantId, { settings: { ...t.settings, flood } });
    this.flood.forget(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.flood', ip, meta: { ...flood, notice: undefined } });
    return this.flood.status(user.tenantId);
  }

  /** Encerra a contenção de um canal antes do prazo (o ataque ou o pico passou). */
  @Roles('admin', 'supervisor')
  @Post('flood/release')
  @HttpCode(200)
  async releaseFlood(@CurrentUser() user: AuthUser, @Body() dto: ReleaseDto, @ClientIp() ip: string) {
    await this.flood.release(user.tenantId, dto.channelId, user.id, ip);
    return this.flood.status(user.tenantId);
  }
}
