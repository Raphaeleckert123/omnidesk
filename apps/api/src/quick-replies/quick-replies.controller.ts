import { Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Repository } from 'typeorm';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { QuickReply } from '../entities/index.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const SHORTCUT = /^[a-z0-9_-]{1,40}$/;

class QuickReplyDto {
  @Transform(trim) @Matches(SHORTCUT, { message: 'Atalho: letras minúsculas, números, - ou _' }) shortcut: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) body: string;
}

class UpdateQuickReplyDto {
  @IsOptional() @Transform(trim) @Matches(SHORTCUT, { message: 'Atalho: letras minúsculas, números, - ou _' }) shortcut?: string;
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) body?: string;
}

@Controller('quick-replies')
export class QuickRepliesController {
  constructor(@InjectRepository(QuickReply) private readonly repo: Repository<QuickReply>) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.repo.find({ where: { tenantId: user.tenantId }, order: { shortcut: 'ASC' } });
  }

  @Roles('admin', 'supervisor')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: QuickReplyDto) {
    if (await this.repo.existsBy({ tenantId: user.tenantId, shortcut: dto.shortcut })) throw new ConflictException('Atalho já existe');
    return this.repo.save(this.repo.create({ ...dto, tenantId: user.tenantId }));
  }

  @Roles('admin', 'supervisor')
  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateQuickReplyDto) {
    const qr = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!qr) throw new NotFoundException();
    if (dto.shortcut && dto.shortcut !== qr.shortcut && (await this.repo.existsBy({ tenantId: user.tenantId, shortcut: dto.shortcut }))) {
      throw new ConflictException('Atalho já existe');
    }
    await this.repo.update(id, dto);
    return this.repo.findOneBy({ id });
  }

  @Roles('admin', 'supervisor')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const res = await this.repo.delete({ id, tenantId: user.tenantId });
    if (!res.affected) throw new NotFoundException('Resposta rápida não encontrada');
  }
}
