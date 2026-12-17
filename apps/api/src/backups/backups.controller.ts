import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { BackupCloudService, PROVIDERS } from './backup-cloud.service.js';
import { BackupsService } from './backups.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class DestinationDto {
  @IsIn(['none', 's3']) type: 'none' | 's3';
  @IsOptional() @IsIn(Object.keys(PROVIDERS)) provider?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) endpoint?: string;
  @IsOptional() @Transform(trim) @Matches(/^[a-z0-9-]{0,40}$/, { message: 'Região: só letras minúsculas, números e hífen' }) region?: string;
  @IsOptional() @Transform(trim) @Matches(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, { message: 'Bucket: nome inválido (letras minúsculas, números, ponto e hífen)' }) bucket?: string;
  @IsOptional() @Transform(trim) @Matches(/^[A-Za-z0-9!_.*'()/-]{0,200}$/, { message: 'Pasta: use letras, números, / - _ .' }) prefix?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) accessKey?: string;
  @IsOptional() @IsBoolean() pathStyle?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(3650) keepDays?: number;
}

class SettingsDto {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) ageRecipient?: string | null;
  @IsOptional() @IsBoolean() includeMedia?: boolean;
  @IsOptional() @IsBoolean() includeLogs?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(23) hour?: number;
  @IsOptional() @IsInt() @Min(1) @Max(365) keepDays?: number;
  @IsOptional() @ValidateNested() @Type(() => DestinationDto) destination?: DestinationDto;
  @IsOptional() @IsString() @MaxLength(300) destinationSecret?: string;
}

@Controller('backups')
@Roles('admin')
export class BackupsController {
  constructor(private readonly svc: BackupsService, private readonly cloud: BackupCloudService) {}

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

  @Get('settings')
  async settings(@CurrentUser() user: AuthUser) {
    await this.svc.assertCanManage(user);
    return this.cloud.view();
  }

  @Put('settings')
  async save(@CurrentUser() user: AuthUser, @Body() dto: SettingsDto, @ClientIp() ip: string) {
    await this.svc.assertCanManage(user);
    return this.cloud.save(user, dto, ip);
  }

  /** Gera o par de chaves da criptografia: a privada volta uma única vez (baixe e guarde fora do servidor). */
  @Post('settings/keypair')
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async keypair(@CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    await this.svc.assertCanManage(user);
    return this.cloud.generateKeypair(user, ip);
  }

  @Post('settings/test')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async test(@CurrentUser() user: AuthUser) {
    await this.svc.assertCanManage(user);
    return this.cloud.test();
  }

  @Post(':id/upload')
  @HttpCode(202)
  async upload(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.svc.assertCanManage(user);
    return this.cloud.retry(id);
  }
}
