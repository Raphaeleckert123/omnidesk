import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { AuditService } from './audit.service.js';

@Controller('audit-logs')
@Roles('admin')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('before') before?: string) {
    return this.audit.list(user.tenantId, 200, before);
  }
}
