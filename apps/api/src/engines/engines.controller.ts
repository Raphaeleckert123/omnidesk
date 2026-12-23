import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { PlatformAccessService } from '../platform/platform-access.service.js';
import { enginesState } from './engine.js';

/** Movimento do servidor: motores ligados, ocupação e se já é hora de aumentar a máquina. */
@Controller('engines')
@Roles('admin')
export class EnginesController {
  constructor(private readonly platform: PlatformAccessService) {}

  @Get('access')
  async access(@CurrentUser() user: AuthUser) {
    return { canView: await this.platform.canSeeServer(user) };
  }

  @Get()
  async state(@CurrentUser() user: AuthUser) {
    if (!(await this.platform.canSeeServer(user))) throw new ForbiddenException('Só quem administra o servidor vê esta tela');
    return { state: enginesState() }; // nulo só nos primeiros segundos
  }
}
