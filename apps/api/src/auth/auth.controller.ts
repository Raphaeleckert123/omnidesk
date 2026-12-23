import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ClientIp, CurrentUser, Public } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { ChangePasswordDto, LoginDto, SetupDto, SignupDto, TotpCodeDto, TotpDisableDto, TotpPasswordDto, VerifyMfaDto } from './auth.dto.js';
import { AuthService, type IssuedSession } from './auth.service.js';
import { LoginGuardService } from './login-guard.service.js';

const REFRESH_COOKIE = 'omni_rt';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly guard: LoginGuardService) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('signup')
  async signup(@Body() dto: SignupDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, await this.auth.signup(dto, this.meta(req)));
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('setup')
  async setup(@Body() dto: SetupDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, await this.auth.setup(dto, this.meta(req)));
  }

  @Public()
  @Throttle({ default: { limit: 240, ttl: 60_000 } }) // as senhas erradas têm limite próprio, bem menor (LoginGuardService.attempt)
  @HttpCode(200)
  @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.guard.attempt('login', req.ip, () => this.auth.login(dto.email, dto.password, this.meta(req), req.cookies?.[REFRESH_COOKIE]));
    if ('mfaRequired' in result) return result;
    return this.respond(req, res, result);
  }

  @Public()
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @HttpCode(200)
  @Post('2fa/verify')
  async verifyMfa(@Body() dto: VerifyMfaDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(req, res, await this.guard.attempt('mfa', req.ip, () => this.auth.verifyMfa(dto.mfaToken, dto.code, this.meta(req))));
  }

  @Public()
  @Throttle({ default: { limit: 600, ttl: 60_000 } }) // toda a empresa pode sair por um IP só
  @HttpCode(200)
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    try {
      return this.respond(req, res, await this.auth.refresh(req.cookies?.[REFRESH_COOKIE], this.meta(req)));
    } catch (err) {
      res.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
      throw err;
    }
  }

  @Public()
  @HttpCode(204)
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(req.cookies?.[REFRESH_COOKIE]);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user);
  }

  @HttpCode(204)
  @Post('password')
  changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto, @ClientIp() ip: string) {
    return this.auth.changePassword(user, dto.currentPassword, dto.newPassword, ip);
  }

  @Post('2fa/setup')
  setup2fa(@CurrentUser() user: AuthUser, @Body() dto: TotpPasswordDto) {
    return this.auth.startTotpSetup(user, dto.password);
  }

  @HttpCode(204)
  @Post('2fa/enable')
  enable2fa(@CurrentUser() user: AuthUser, @Body() dto: TotpCodeDto, @ClientIp() ip: string) {
    return this.auth.confirmTotp(user, dto.code, ip);
  }

  @HttpCode(204)
  @Post('2fa/disable')
  disable2fa(@CurrentUser() user: AuthUser, @Body() dto: TotpDisableDto, @ClientIp() ip: string) {
    return this.auth.disableTotp(user, dto.code, dto.password, ip);
  }

  @Public()
  @Get('config')
  async publicConfig() {
    return { allowSignup: config.allowSignup, setupRequired: await this.auth.setupRequired() };
  }

  private meta(req: Request) {
    return { ip: req.ip, userAgent: req.headers['user-agent'] };
  }

  /** Refresh token vai em cookie httpOnly (inacessível ao JavaScript); access token vai no corpo. */
  private respond(req: Request, res: Response, session: IssuedSession) {
    res.cookie(REFRESH_COOKIE, session.refreshToken, {
      httpOnly: true,
      // Em produção sempre; fora dela, sempre que a conexão for HTTPS.
      secure: config.isProd || req.secure,
      sameSite: 'strict',
      path: '/api/auth',
      maxAge: config.refreshTokenTtlDays * 86_400_000,
    });
    return { accessToken: session.accessToken, user: session.user };
  }
}
