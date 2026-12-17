import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import type { CampaignRepeat } from '../entities/campaign.entity.js';
import { CampaignsService } from './campaigns.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class TemplateDto {
  @IsString() @MinLength(1) @MaxLength(512) name: string;
  @IsString() @MinLength(2) @MaxLength(15) language: string;
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(500, { each: true }) variables: string[];
}

class AudienceDto {
  @IsIn(['base', 'csv']) source: 'base' | 'csv';
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsUUID('all', { each: true }) tagIds?: string[];
  @IsOptional() @IsIn(['any', 'all']) tagMode?: 'any' | 'all';
}

class CampaignDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsUUID() channelId?: string;
  @IsOptional() @ValidateNested() @Type(() => TemplateDto) template?: TemplateDto;
  @IsOptional() @ValidateNested() @Type(() => AudienceDto) audience?: AudienceDto;
  @IsOptional() @IsString() @MaxLength(5_000_000) csv?: string;
  @IsOptional() @IsBoolean() saveToBase?: boolean;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsISO8601() startAt?: string | null;
  @IsOptional() @IsIn(['none', 'daily', 'weekly', 'monthly']) repeat?: CampaignRepeat;
  @IsOptional() @IsInt() @Min(1) @Max(1000) ratePerMinute?: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() replyTagId?: string | null;
  @IsOptional() @IsBoolean() draft?: boolean;
}

class PreviewDto {
  @ValidateNested() @Type(() => AudienceDto) audience: AudienceDto;
  @IsOptional() @IsString() @MaxLength(5_000_000) csv?: string;
}

/** Campanhas e rotinas de disparo de templates do WhatsApp. Só administradores e supervisores. */
@Controller('campaigns')
@Roles('admin', 'supervisor')
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.campaigns.listAll(user);
  }

  @Post('preview')
  @HttpCode(200)
  preview(@CurrentUser() user: AuthUser, @Body() dto: PreviewDto) {
    return this.campaigns.preview(user, dto);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.get(user, id);
  }

  @Get(':id/sends')
  sends(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: { status?: string; run?: number; limit?: number; offset?: number }) {
    const status = ['pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped'].includes(q.status ?? '') ? q.status : undefined;
    return this.campaigns.listSends(user, id, { ...q, status });
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CampaignDto) {
    return this.campaigns.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CampaignDto) {
    return this.campaigns.update(user, id, dto);
  }

  @Post(':id/:action')
  @HttpCode(200)
  act(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('action') action: string) {
    if (!['start', 'pause', 'resume', 'cancel'].includes(action)) throw new NotFoundException();
    return this.campaigns.action(user, id, action as 'start' | 'pause' | 'resume' | 'cancel');
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.campaigns.remove(user, id);
  }
}
