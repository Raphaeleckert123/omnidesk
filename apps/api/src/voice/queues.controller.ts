import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { isValidTimezone } from '../common/business-hours.js';
import type { BusinessHours } from '../entities/tenant.entity.js';
import { QUEUE_STRATEGIES, type QueueOverflow, type QueueStrategy, type VoiceQueue } from '../entities/voice-queue.entity.js';
import { VoiceQueuesService } from './queues.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** null apaga o valor (volta a seguir o canal); ausente não mexe. */
const nullable = () => ValidateIf((_o, v) => v !== null && v !== undefined);

class QueueDto {
  @IsOptional() @IsIn(QUEUE_STRATEGIES) strategy?: QueueStrategy;
  @IsOptional() @IsIn(['department', 'custom']) membership?: 'department' | 'custom';
  @nullable() @IsInt() @Min(5) @Max(60) ringSeconds?: number | null;
  @nullable() @IsInt() @Min(0) @Max(300) wrapUpSeconds?: number | null;
  @nullable() @IsInt() @Min(15) @Max(3600) maxWaitSeconds?: number | null;
  @nullable() @IsInt() @Min(1) @Max(1000) maxWaiting?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(3600) tierDelaySeconds?: number;
  @IsOptional() @IsInt() @Min(0) @Max(3600) agingSeconds?: number;
  @IsOptional() @IsInt() @Min(0) @Max(600) stickySeconds?: number;
  @IsOptional() @IsInt() @Min(0) @Max(600) announceSeconds?: number;
  @IsOptional() @IsBoolean() callback?: boolean;
  @IsOptional() @IsBoolean() survey?: boolean;
  @nullable() @IsInt() @Min(5) @Max(600) slaSeconds?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(100) slaTarget?: number;
  @nullable() @IsInt() @Min(5) @Max(3600) alertWaitSeconds?: number | null;
  @nullable() @IsObject() hours?: BusinessHours | null;
  @IsOptional() @IsObject() overflow?: QueueOverflow;
  @IsOptional() @IsInt() @Min(0) @Max(10000) position?: number;
}

class CreateQueueDto extends QueueDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsUUID() departmentId: string;
}

class UpdateQueueDto extends QueueDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsUUID() departmentId?: string;
}

class MemberDto {
  @IsUUID() userId: string;
  @IsOptional() @IsInt() @Min(1) @Max(5) level?: number;
  @IsOptional() @IsInt() @Min(1) @Max(10) skill?: number;
  @nullable() @IsObject() hours?: BusinessHours | null;
}

class MembersDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => MemberDto) members: MemberDto[];
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
/** Horário de fila ou escala: mesmo formato do horário da empresa, conferido antes de guardar. */
export function checkHours(h: BusinessHours | null | undefined): BusinessHours | null | undefined {
  if (h === null || h === undefined) return h;
  const bad = (why: string): never => { throw new BadRequestException(`Horário inválido: ${why}`); };
  if (typeof h.enabled !== 'boolean') bad('"enabled" deve ser verdadeiro ou falso');
  if (typeof h.timezone !== 'string' || !isValidTimezone(h.timezone)) bad('fuso desconhecido');
  const days: BusinessHours['days'] = {};
  for (const [day, ranges] of Object.entries(h.days ?? {})) {
    if (!/^[0-6]$/.test(day) || !Array.isArray(ranges) || ranges.length > 6) bad('dias de 0 (domingo) a 6');
    days[day] = (ranges as { start: string; end: string }[]).map((r) => {
      if (!TIME.test(r?.start) || !TIME.test(r?.end) || r.start >= r.end) bad('faixa de horário');
      return { start: r.start, end: r.end };
    });
  }
  const holidays = (h.holidays ?? []).slice(0, 100);
  if (holidays.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) bad('feriados no formato AAAA-MM-DD');
  return { enabled: h.enabled, timezone: h.timezone, days, holidays, offHoursMessage: '' };
}

const ACTIONS = ['timeout', 'full', 'empty', 'closed'] as const;
function checkOverflow(o: QueueOverflow | undefined): QueueOverflow | undefined {
  if (!o) return o;
  const out: QueueOverflow = {};
  for (const [k, v] of Object.entries(o)) {
    if (!(ACTIONS as readonly string[]).includes(k)) throw new BadRequestException('Regra de transbordo desconhecida');
    if (v === null || v === undefined) continue;
    const key = k as (typeof ACTIONS)[number];
    if (v.type === 'announce') out[key] = { type: 'announce' };
    else if (v.type === 'queue' && typeof v.queueId === 'string' && /^[0-9a-f-]{36}$/i.test(v.queueId)) out[key] = { type: 'queue', queueId: v.queueId };
    else throw new BadRequestException('Regra de transbordo inválida');
  }
  return out;
}

function clean<T extends QueueDto>(dto: T): Partial<VoiceQueue> {
  return { ...dto, ...(dto.hours !== undefined ? { hours: checkHours(dto.hours) } : {}), ...(dto.overflow !== undefined ? { overflow: checkOverflow(dto.overflow) } : {}) };
}

/** Filas de telefone: todo setor tem a principal; o administrador cria as extras. */
@Controller('voice/queues')
@Roles('admin')
export class VoiceQueuesController {
  constructor(private readonly queues: VoiceQueuesService) {}

  @Roles('admin', 'supervisor', 'agent')
  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.queues.list(user.tenantId);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateQueueDto, @ClientIp() ip: string) {
    return this.queues.create(user, clean(dto) as Partial<VoiceQueue> & { departmentId: string; name: string }, ip);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateQueueDto, @ClientIp() ip: string) {
    return this.queues.update(user, id, clean(dto), ip);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    return this.queues.remove(user, id, ip);
  }

  @Put(':id/members')
  members(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MembersDto, @ClientIp() ip: string) {
    const members = dto.members.map((m) => ({ ...m, hours: checkHours(m.hours) ?? null }));
    return this.queues.setMembers(user, id, members, ip);
  }
}
