import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Can, CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import type { AutomationAction, AutomationConditions } from '../entities/automation.entity.js';
import { AUTOMATION_TRIGGERS } from '../entities/automation.entity.js';
import { AutomationService } from './automation.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class RuleDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsIn([...AUTOMATION_TRIGGERS]) trigger?: string;
  @IsOptional() @IsObject() conditions?: AutomationConditions;
  @IsOptional() @IsArray() actions?: AutomationAction[];
}

/** Regras de automação por evento e o histórico das execuções. */
@Controller('automations')
@Can('automation.manage')
export class AutomationController {
  constructor(private readonly svc: AutomationService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) { return this.svc.list(user); }

  @Get('runs')
  history(@CurrentUser() user: AuthUser, @Query('ruleId') ruleId?: string, @Query('status') status?: string, @Query('limit') limit?: string) {
    return this.svc.history(user, { ruleId, status, limit: Number(limit) });
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: RuleDto) { return this.svc.create(user, dto); }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RuleDto) { return this.svc.update(user, id, dto); }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.remove(user, id); }
}
