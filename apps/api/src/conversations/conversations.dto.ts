import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class ListConversationsQuery {
  @IsIn(['mine', 'queue', 'all', 'closed']) view: 'mine' | 'queue' | 'all' | 'closed';
  @IsOptional() @IsString() @MaxLength(100) search?: string;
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
