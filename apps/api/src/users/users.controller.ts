import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { AgentStatusDto, CreateUserDto, UpdateUserDto } from './users.dto.js';
import { UsersService } from './users.service.js';

@Controller('users')
export class UsersController {
  constructor(private readonly svc: UsersService) {}

  /** Lista usada para transferências: qualquer atendente pode ver os colegas. */
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const all = await this.svc.list(user.tenantId);
    if (isSupervisor(user)) return all;
    // Atendentes só veem o necessário para transferir conversas.
    return all.filter((u) => u.active).map(({ id, name, departmentIds, online, agentStatus }) => ({ id, name, departmentIds, online, agentStatus }));
  }

  @Patch('me/status')
  status(@CurrentUser() user: AuthUser, @Body() dto: AgentStatusDto) {
    return this.svc.setStatus(user, dto.status);
  }

  @Roles('admin')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateUserDto, @ClientIp() ip: string) {
    return this.svc.create(user, dto, ip);
  }

  @Roles('admin')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto, @ClientIp() ip: string) {
    return this.svc.update(user, id, dto, ip);
  }
}
