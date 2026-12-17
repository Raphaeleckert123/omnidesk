import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { Can, CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { AuditService } from './audit.service.js';

@Controller('audit-logs')
@Can('audit.view')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('before') before?: string, @Query('action') action?: string) {
    if (action !== undefined && !/^[a-z0-9_.]{1,64}$/.test(action)) throw new BadRequestException('Filtro de ação inválido');
    return this.audit.list(user.tenantId, 200, before, action);
  }
}
