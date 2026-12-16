import { Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { CreateClientDto, SuspendClientDto } from './platform.dto.js';
import { PlatformService } from './platform.service.js';

/** Empresas clientes da plataforma. Só o administrador da plataforma (ver PlatformAccessService). */
@Controller('platform')
@Roles('admin')
export class PlatformController {
  constructor(private readonly svc: PlatformService) {}

  /** Para o painel mostrar ou esconder o menu "Clientes". */
  @Get('access')
  async access(@CurrentUser() user: AuthUser) {
    return { canManage: await this.svc.canManage(user) };
  }

  @Get('tenants')
  list(@CurrentUser() user: AuthUser, @Query('days', new DefaultValuePipe(30), ParseIntPipe) days: number) {
    return this.svc.list(user, Math.min(Math.max(days, 1), 366));
  }

  @Post('tenants')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateClientDto, @ClientIp() ip: string) {
    return this.svc.create(user, dto, ip);
  }

  @Post('tenants/:id/suspend')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  suspend(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SuspendClientDto, @ClientIp() ip: string) {
    return this.svc.suspend(user, id, dto.reason, ip);
  }

  @Post('tenants/:id/reactivate')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  reactivate(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    return this.svc.reactivate(user, id, ip);
  }
}
