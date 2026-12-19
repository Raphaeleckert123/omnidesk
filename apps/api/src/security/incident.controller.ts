import { Body, Controller, Get, HttpCode, NotFoundException, Patch, Post, Put } from '@nestjs/common';
import { IsDateString, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { IncidentService } from './incident.service.js';

class StartDto {
  @IsString() @MinLength(2) @MaxLength(120) title: string;
  @IsOptional() @IsString() @MaxLength(600) message?: string;
  @IsOptional() @IsDateString() expectedAt?: string;
}
class UpdateDto {
  @IsOptional() @IsString() @MaxLength(120) title?: string;
  @IsOptional() @IsString() @MaxLength(600) message?: string;
  @IsOptional() expectedAt?: string | null;
}
class ResolveDto { @IsOptional() @IsString() @MaxLength(600) message?: string }
class ConfigDto {
  @IsInt() @Min(0) @Max(100000) autoQueueAbove: number;
  @IsInt() @Min(0) @Max(100000) recoverBelow: number;
  @IsInt() @Min(1) @Max(1440) cooldownMin: number;
  @IsString() @MaxLength(600) defaultMessage: string;
  @IsString() @MaxLength(600) resolutionMessage: string;
}

/** Modo incidente: aviso de falha em massa com previsão de normalização. */
@Controller('incidents')
export class IncidentController {
  constructor(private readonly svc: IncidentService) {}

  @Get()
  status(@CurrentUser() user: AuthUser) { return this.svc.status(user.tenantId); }

  @Roles('admin', 'supervisor')
  @Post()
  @HttpCode(200)
  async start(@CurrentUser() user: AuthUser, @Body() dto: StartDto, @ClientIp() ip: string) {
    await this.svc.start(user.tenantId, user.id, dto, 'manual', ip);
    return this.svc.status(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Patch()
  async update(@CurrentUser() user: AuthUser, @Body() dto: UpdateDto, @ClientIp() ip: string) {
    if (dto.expectedAt && Number.isNaN(Date.parse(dto.expectedAt))) throw new NotFoundException();
    if (!(await this.svc.update(user.tenantId, user.id, dto, ip))) throw new NotFoundException('Nenhum incidente ativo');
    return this.svc.status(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Post('resolve')
  @HttpCode(200)
  async resolve(@CurrentUser() user: AuthUser, @Body() dto: ResolveDto, @ClientIp() ip: string) {
    if (!(await this.svc.resolve(user.tenantId, user.id, dto.message, ip))) throw new NotFoundException('Nenhum incidente ativo');
    return this.svc.status(user.tenantId);
  }

  @Roles('admin')
  @Put('config')
  async config(@CurrentUser() user: AuthUser, @Body() dto: ConfigDto, @ClientIp() ip: string) {
    await this.svc.configure(user.tenantId, user.id, ip, dto);
    return this.svc.status(user.tenantId);
  }
}
