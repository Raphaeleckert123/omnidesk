import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateClientDto {
  @IsString() @MinLength(2) @MaxLength(120) companyName: string;
  @IsString() @MinLength(2) @MaxLength(120) adminName: string;
  @IsEmail() @MaxLength(200) adminEmail: string;
}

export class SuspendClientDto {
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
