import { IsEmail, IsString, Length, Matches, MaxLength, MinLength } from 'class-validator';

export const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{10,}$/;
export const PASSWORD_MESSAGE = 'A senha deve ter ao menos 10 caracteres, com letra maiúscula, minúscula e número';

export class LoginDto {
  @IsEmail() @MaxLength(200) email: string;
  @IsString() @MaxLength(200) password: string;
}

export class VerifyMfaDto {
  @IsString() @MaxLength(1000) mfaToken: string;
  @IsString() @Length(6, 6) code: string;
}

export class SignupDto {
  @IsString() @MinLength(2) @MaxLength(120) companyName: string;
  @IsString() @MinLength(2) @MaxLength(120) name: string;
  @IsEmail() @MaxLength(200) email: string;
  @IsString() @Matches(PASSWORD_RULE, { message: PASSWORD_MESSAGE }) password: string;
}

export class SetupDto extends SignupDto {
  @IsString() @MinLength(8) @MaxLength(100) setupCode: string;
}

export class TotpCodeDto {
  @IsString() @Length(6, 6) code: string;
}

export class ChangePasswordDto {
  @IsString() @MaxLength(200) currentPassword: string;
  @IsString() @Matches(PASSWORD_RULE, { message: PASSWORD_MESSAGE }) newPassword: string;
}

/** Mudar o 2FA exige a senha atual (um token de acesso roubado não basta para trocar o autenticador). */
export class TotpPasswordDto {
  @IsString() @MinLength(1) @MaxLength(200) password: string;
}

export class TotpDisableDto extends TotpCodeDto {
  @IsString() @MinLength(1) @MaxLength(200) password: string;
}
