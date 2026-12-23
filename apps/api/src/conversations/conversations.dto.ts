import { Transform } from 'class-transformer';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, Max, Min, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class ListConversationsQuery {
  @IsIn(['mine', 'queue', 'all', 'closed']) view: 'mine' | 'queue' | 'all' | 'closed';
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  /** Etiqueta do atendimento ou do cliente. */
  @IsOptional() @IsUUID() tagId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(2) priority?: number;
  @IsOptional() @IsUUID() channelId?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  /** breached = SLA estourado; stalled = cliente esperando resposta além do limite do setor (padrão 15 min); unanswered = sem primeira resposta. */
  @IsOptional() @IsIn(['breached', 'stalled', 'unanswered']) flag?: 'breached' | 'stalled' | 'unanswered';
}

export class HistoryListQuery {
  @IsOptional() @IsDateString() before?: string;
}

export class HistorySearchQuery {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(100) q: string;
  @IsOptional() @IsString() @MaxLength(80) cursor?: string;
}

/** Mensagem de referência: ler em volta dela, antes ou depois. */
export class HistoryMessagesQuery {
  @IsOptional() @IsUUID() around?: string;
  @IsOptional() @IsUUID() before?: string;
  @IsOptional() @IsUUID() after?: string;
}

export class PriorityDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(2) priority: number;
}

export class SendMessageDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) body: string;
  @IsOptional() @IsBoolean() internal?: boolean;
}

export class TransferDto {
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsUUID() userId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) note?: string;
}

export class UpdateContactDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) email?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(30) phone?: string;
}

export class AttachmentDto {
  @IsOptional() @IsString() @MaxLength(1000) caption?: string;
  @IsOptional() @IsIn(['true', 'false']) internal?: 'true' | 'false';
}

export class TemplateDto {
  @IsString() @Matches(/^[a-z0-9_]{1,512}$/) name: string;
  @IsString() @Matches(/^[a-zA-Z_]{2,10}$/) language: string;
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(1024, { each: true }) variables: string[];
}

export class OutboundDto {
  @IsUUID() channelId: string;
  @IsString() @MaxLength(30) phone: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @ValidateNested() @Type(() => TemplateDto) template: TemplateDto;
}
