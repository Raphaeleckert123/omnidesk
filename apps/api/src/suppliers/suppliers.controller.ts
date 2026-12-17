import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { Can, CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { SuppliersService } from './suppliers.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const nullable = () => ValidateIf((_, v) => v !== null);

export class SupplierDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @nullable() @IsString() @MaxLength(120) tradeName?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(30) document?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(30) phone?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(160) email?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(120) contactName?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(60) category?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(300) address?: string | null;
  @IsOptional() @nullable() @IsString() @MaxLength(4000) notes?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Cadastro de fornecedores: todos consultam e cadastram; excluir é só do administrador. */
@Controller('suppliers')
export class SuppliersController {
  constructor(private readonly svc: SuppliersService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('q') q?: string, @Query('category') category?: string, @Query('active') active?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.svc.list(user, { q, category, active, limit: Number(limit), offset: Number(offset) });
  }

  @Get('categories')
  categories(@CurrentUser() user: AuthUser) { return this.svc.categories(user); }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.get(user, id); }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: SupplierDto) { return this.svc.create(user, dto); }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierDto) { return this.svc.update(user, id, dto); }

  @Can('suppliers.delete')
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.remove(user, id); }
}
