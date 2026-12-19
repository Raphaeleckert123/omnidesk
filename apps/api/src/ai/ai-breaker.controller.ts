import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { IsBoolean, IsInt, IsString, Max, MaxLength, Min } from 'class-validator';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { AiBreakerService } from './ai-breaker.service.js';

class BreakerDto {
  @IsBoolean() auto: boolean;
  @IsInt() @Min(0) @Max(100000) queueAbove: number;
  @IsInt() @Min(0) @Max(100000) recoverBelow: number;
  @IsInt() @Min(0) @Max(1_000_000_000) tokensPerHour: number;
  @IsInt() @Min(0) @Max(1000) turnsPer10Min: number;
  @IsInt() @Min(1) @Max(1440) cooldownMin: number;
  @IsString() @MaxLength(600) message: string;
}

/** Disjuntor da IA: estado, botão de incidente e gatilhos automáticos. */
@Controller('ai/breaker')
export class AiBreakerController {
  constructor(private readonly svc: AiBreakerService) {}

  @Get()
  status(@CurrentUser() user: AuthUser) { return this.svc.status(user.tenantId); }

  @Roles('admin')
  @Put()
  async configure(@CurrentUser() user: AuthUser, @Body() dto: BreakerDto, @ClientIp() ip: string) {
    await this.svc.configure(user.tenantId, user.id, ip, dto);
    return this.svc.status(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Post('trip')
  @HttpCode(200)
  async trip(@CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    await this.svc.trip(user.tenantId, 'manual', user.id, ip);
    return this.svc.status(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Post('reset')
  @HttpCode(200)
  async reset(@CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    await this.svc.reset(user.tenantId, user.id, ip);
    return this.svc.status(user.tenantId);
  }
}
