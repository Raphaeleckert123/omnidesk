import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import { remoteAccessEnabled } from '../common/network.js';
import { PERMISSION_KEYS, PERMISSIONS } from '../common/permissions.js';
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

  /** Catálogo de permissões e o padrão de cada perfil (para a tela de usuários). */
  @Roles('admin')
  @Get('permissions')
  catalog() {
    return PERMISSION_KEYS.map((key) => ({ key, label: PERMISSIONS[key].label, roles: PERMISSIONS[key].roles }));
  }

  /** O servidor tem rede de acesso remoto (VPN) configurada? A tela de usuários só mostra a opção nesse caso. */
  @Roles('admin')
  @Get('remote-access')
  remoteAccess() {
    return { enabled: remoteAccessEnabled };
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

  /** Pessoa perdeu o celular do 2FA: o administrador desliga, as sessões caem e ela ativa de novo na rede da empresa. */
  @Roles('admin')
  @Post(':id/reset-2fa')
  @HttpCode(204)
  reset2fa(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    return this.svc.resetTotp(user, id, ip);
  }

  @Roles('admin')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto, @ClientIp() ip: string) {
    return this.svc.update(user, id, dto, ip);
  }
}
