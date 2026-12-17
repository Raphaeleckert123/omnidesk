import { Body, Controller, Get, HttpCode, Post, Put, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { Equals, IsBoolean, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { Tenant } from '../entities/index.js';
import { PrivacyService, privacyOf } from './privacy.service.js';

class SubjectQuery {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() contactId?: string;
}

class AnonymizeDto extends SubjectQuery {
  /** Confirmação explícita: a operação não pode ser desfeita. */
  @Equals('ANONIMIZAR', { message: 'Digite ANONIMIZAR para confirmar' }) confirm: string;
}

class PrivacyDto {
  @IsInt() @Min(0) @Max(3650) conversationDays: number;
  @IsInt() @Min(0) @Max(3650) recordingDays: number;
  @IsInt() @Min(0) @Max(3650) mediaDays: number;
  @IsBoolean() anonymizeContacts: boolean;
}

/** LGPD: direitos do titular (relatório e anonimização) e prazos de guarda. Só administradores. */
@Roles('admin')
@Controller()
export class PrivacyController {
  constructor(
    private readonly privacy: PrivacyService,
    private readonly audit: AuditService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
  ) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('privacy/export')
  export(@CurrentUser() user: AuthUser, @Query() q: SubjectQuery, @ClientIp() ip: string) {
    return this.privacy.export(user, q, ip);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('privacy/anonymize')
  @HttpCode(200)
  anonymize(@CurrentUser() user: AuthUser, @Body() dto: AnonymizeDto, @ClientIp() ip: string) {
    return this.privacy.anonymize(user, { customerId: dto.customerId, contactId: dto.contactId }, ip);
  }

  @Get('settings/privacy')
  async get(@CurrentUser() user: AuthUser) {
    const p = await this.privacy.settingsOf(user.tenantId);
    return { ...p, pending: await this.privacy.pending(user.tenantId, p) };
  }

  @Put('settings/privacy')
  async put(@CurrentUser() user: AuthUser, @Body() dto: PrivacyDto, @ClientIp() ip: string) {
    const t = await this.tenants.findOneByOrFail({ id: user.tenantId });
    const privacy = privacyOf({ conversationDays: dto.conversationDays, recordingDays: dto.recordingDays, mediaDays: dto.mediaDays, anonymizeContacts: dto.anonymizeContacts });
    await this.tenants.update(user.tenantId, { settings: { ...t.settings, privacy } });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'settings.privacy', ip, meta: { ...privacy } });
    return { ...privacy, pending: await this.privacy.pending(user.tenantId, privacy) };
  }

  /** Aplica os prazos agora (em vez de esperar a rotina de hora em hora). */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('privacy/retention/run')
  @HttpCode(200)
  async run(@CurrentUser() user: AuthUser) {
    return this.privacy.applyRetention(user.tenantId);
  }
}
