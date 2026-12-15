import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { BackupsService } from './backups.service.js';

@Controller('backups')
@Roles('admin')
export class BackupsController {
  constructor(private readonly svc: BackupsService) {}

  /** Diz ao painel se este administrador cuida dos backups do servidor (para mostrar ou esconder o menu). */
  @Get('access')
  async access(@CurrentUser() user: AuthUser) {
    return { canManage: await this.svc.canManage(user) };
  }

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.svc.list(user);
  }

  @Post()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  request(@CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    return this.svc.request(user, ip);
  }
}
