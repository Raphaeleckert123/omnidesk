import { BadRequestException, Body, Controller, Get, Put } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsObject, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';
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

@Controller('settings')
export class SettingsController {
  constructor(private readonly audit: AuditService, @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>) {}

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
}
