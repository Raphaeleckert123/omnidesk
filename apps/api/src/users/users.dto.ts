import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { PASSWORD_MESSAGE, PASSWORD_RULE } from '../auth/auth.dto.js';
import { PERMISSION_KEYS } from '../common/permissions.js';
import { ROLES, type Role } from '../common/types.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateUserDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(120) name: string;
  @Transform(trim) @IsEmail() @MaxLength(200) email: string;
  @IsString() @Matches(PASSWORD_RULE, { message: PASSWORD_MESSAGE }) password: string;
  @IsIn(ROLES) role: Role;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxConcurrent?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsUUID('all', { each: true }) departmentIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsIn(PERMISSION_KEYS, { each: true }) permissions?: string[];
  @IsOptional() @IsBoolean() remoteAccess?: boolean;
}

export class UpdateUserDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsIn(ROLES) role?: Role;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxConcurrent?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsUUID('all', { each: true }) departmentIds?: string[];
  @IsOptional() @IsString() @Matches(PASSWORD_RULE, { message: PASSWORD_MESSAGE }) password?: string;
  /** Liberar entrada pela VPN de acesso remoto (a pessoa também precisa ativar o 2FA). */
  @IsOptional() @IsBoolean() remoteAccess?: boolean;
  /** Permissões desejadas (substitui os ajustes). Ignorado para administradores, que têm todas. */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsIn(PERMISSION_KEYS, { each: true }) permissions?: string[];
}

export class AgentStatusDto {
  @IsIn(['available', 'paused']) status: 'available' | 'paused';
}
