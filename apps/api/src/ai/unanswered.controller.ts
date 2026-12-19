import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { UnansweredService } from './unanswered.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class AnswerDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(160) title?: string;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(20000) content: string;
}

/** Perguntas sem resposta: o que os clientes perguntaram e a IA não achou na base de conhecimento. */
@Controller('knowledge/unanswered')
@Roles('admin', 'supervisor')
export class UnansweredController {
  constructor(private readonly svc: UnansweredService, private readonly audit: AuditService) {}

  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('status') status?: string) {
    const s = status === 'answered' || status === 'ignored' ? status : 'open';
    return { items: await this.svc.list(user.tenantId, s), open: await this.svc.openCount(user.tenantId) };
  }

  @Post(':id/answer')
  async answer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AnswerDto, @ClientIp() ip: string) {
    const r = await this.svc.answer(user.tenantId, user.id, id, dto);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'knowledge.unanswered_answer', entity: 'knowledge', entityId: r.article.id, ip });
    return r;
  }

  @Post(':id/ignore')
  @HttpCode(200)
  ignore(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.ignore(user.tenantId, user.id, id); }

  @Post(':id/reopen')
  @HttpCode(200)
  reopen(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.reopen(user.tenantId, id); }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { await this.svc.remove(user.tenantId, id); }
}
