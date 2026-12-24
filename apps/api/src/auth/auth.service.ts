import type { Role } from '../common/types.js';
import { effectivePermissions } from '../common/permissions.js';
import { sel } from '../common/types.js';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, UnauthorizedException, type OnApplicationBootstrap } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { generateSecret, generateURI, verify as verifyTotp } from 'otplib';
import QRCode from 'qrcode';
import { DataSource, IsNull, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt, randomToken, sha256 } from '../common/crypto.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Department, DepartmentMember, RefreshToken, Tenant, User } from '../entities/index.js';
import type { SetupDto, SignupDto } from './auth.dto.js';
import { AbuseGuardService } from '../security/abuse-guard.service.js';
import { LoginGuardService } from './login-guard.service.js';
import { checkPassword } from './password.js';
import { RedisService } from '../common/redis.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { revokedSessionKey, TokenVerifier } from '../common/guards.js';
import { TENANT_SUSPENDED } from '../common/tenant-status.service.js';
import { panelZone, REMOTE_DENIED } from '../common/network.js';

export interface SessionMeta { ip?: string; userAgent?: string }

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  user: PublicUser;
}

export interface PublicUser {
  id: string; tenantId: string; name: string; email: string; role: string;
  totpEnabled: boolean; agentStatus: string; tenantName?: string; permissions: string[];
}

// Hash fixo usado quando o e-mail não existe, para o tempo de resposta não revelar quais e-mails estão cadastrados.
const DUMMY_HASH = await argon2.hash('senha-inexistente-para-tempo-constante');

@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private readonly log = new Logger('Setup');
  /** Código do primeiro acesso: o do .env (SETUP_CODE) ou um sorteado a cada subida e mostrado só no log do servidor. */
  private readonly setupCode = config.setupCode ?? randomToken(12);

  constructor(
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly loginGuard: LoginGuardService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    private readonly abuse: AbuseGuardService,
    private readonly verifier: TokenVerifier,
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(RefreshToken) private readonly refreshTokens: Repository<RefreshToken>,
  ) {}

  static hashPassword(password: string) {
    return argon2.hash(password, { type: argon2.argon2id });
  }

  async signup(dto: SignupDto, meta: SessionMeta): Promise<IssuedSession> {
    if (!config.allowSignup) throw new ForbiddenException('Cadastro de novas empresas desativado');
    const email = dto.email.toLowerCase().trim();
    // E-mail reservado no .env (backups, empresas clientes) não se registra pelo cadastro público.
    const reserved = config.platformAdminEmails.includes(email) || config.backupAdminEmails.includes(email);
    if (reserved || (await this.users.existsBy({ email }))) throw new ConflictException('E-mail já cadastrado');

    const passwordHash = await AuthService.hashPassword(dto.password);
    const user = await this.ds.transaction((em) => this.createCompany(em, dto, email, passwordHash));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'tenant.signup', ip: meta.ip });
    return this.issueSession(user, meta);
  }


  private async createCompany(em: DataSource['manager'], dto: { companyName: string; name: string }, email: string, passwordHash: string) {
    const slugBase = dto.companyName.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'empresa';
    const tenant = await em.save(Tenant, em.create(Tenant, { name: dto.companyName, slug: `${slugBase}-${randomToken(4).toLowerCase()}` }));
    const u = await em.save(User, em.create(User, { tenantId: tenant.id, name: dto.name, email, passwordHash, role: 'admin' }));
    const dept = await em.save(Department, em.create(Department, { tenantId: tenant.id, name: 'Atendimento', distribution: 'least_busy' }));
    await em.save(DepartmentMember, { departmentId: dept.id, userId: u.id, tenantId: tenant.id });
    return u;
  }

  /** Instalação nova: ainda não existe nenhum usuário. */
  async setupRequired(): Promise<boolean> {
    return (await this.users.count({ take: 1 })) === 0;
  }

  async onApplicationBootstrap() {
    if (await this.setupRequired()) {
      const line = '='.repeat(64);
      this.log.warn(`\n${line}\nPRIMEIRO ACESSO: nenhum usuário cadastrado.\nAbra o painel e crie o administrador em /setup.\nCódigo de instalação: ${config.setupCode ? '(o definido em SETUP_CODE)' : this.setupCode}\n${line}`);
      return;
    }
    // Instalações antigas criadas com o seed de demonstração: avisa alto se ainda existir login de demonstração ativo.
    const demo = await this.users.find({ where: { active: true }, select: sel<User>('id', 'email', 'passwordHash') });
    for (const u of demo.filter((x) => /@(demo\.local|teste\.invalid)$/i.test(x.email))) {
      this.log.error(`ATENÇÃO: o usuário de demonstração ${u.email} está ativo. Desative-o (node dist/remove-demo.js) antes de usar em produção.`);
    }
  }

  /** Cria a primeira empresa e o administrador. Só funciona enquanto não houver nenhum usuário, e exige o código de instalação. */
  async setup(dto: SetupDto, meta: SessionMeta): Promise<IssuedSession> {
    const a = Buffer.from(sha256(dto.setupCode.trim())), b = Buffer.from(sha256(this.setupCode));
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      await this.audit.log({ action: 'setup.bad_code', ip: meta.ip });
      throw new ForbiddenException('Código de instalação inválido');
    }
    const email = dto.email.toLowerCase().trim();
    const passwordHash = await AuthService.hashPassword(dto.password);
    const user = await this.ds.transaction(async (em) => {
      // Trava global: duas requisições juntas não criam dois administradores.
      await em.query('SELECT pg_advisory_xact_lock(727001)');
      if ((await em.count(User, { take: 1 })) > 0) throw new ConflictException('O sistema já foi configurado');
      return this.createCompany(em, dto, email, passwordHash);
    });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'tenant.setup', ip: meta.ip });
    return this.issueSession(user, meta);
  }

  /**
   * Primeira etapa do login. Se o usuário tiver 2FA, devolve um token temporário de MFA.
   * `deviceToken` é o refresh token (cookie) que o navegador já tiver: prova de aparelho conhecido.
   */
  async login(emailRaw: string, password: string, meta: SessionMeta, deviceToken?: string) {
    const email = emailRaw.toLowerCase().trim();
    const ip = meta.ip ?? 'desconhecido';
    const user = await this.users.findOne({
      where: { email },
      select: sel<User>('id', 'tenantId', 'name', 'email', 'role', 'active', 'passwordHash', 'totpEnabled', 'agentStatus', 'tokenVersion', 'permissionsExtra', 'permissionsRevoked'),
    });

    if (!user || !user.active) {
      if (this.abuse.isStaleLogin(email)) await this.abuse.trip('stale_login', ip === 'desconhecido' ? undefined : ip, { email: email.slice(0, 80) });
    }
    if (!user) {
      await checkPassword(DUMMY_HASH, password);
      throw new UnauthorizedException('E-mail ou senha inválidos');
    }
    const knownDevice = await this.isKnownDevice(user.id, deviceToken);
    const block = await this.loginGuard.blocked(user.id, user.tenantId, ip, knownDevice);
    if (block) {
      throw new ForbiddenException(
        block === 'pair'
          ? 'Muitas tentativas erradas a partir deste local. Tente novamente em alguns minutos.'
          : 'Login temporariamente restrito por excesso de tentativas. Entre por um aparelho já conectado ou tente mais tarde.',
      );
    }

    const ok = await checkPassword(user.passwordHash, password);
    if (!ok || !user.active) {
      if (ok && !user.active) throw new UnauthorizedException('Usuário desativado');
      const lockedNow = await this.loginGuard.fail(user.id, user.tenantId, ip);
      await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: lockedNow ? 'auth.locked' : 'auth.login_failed', ip: meta.ip });
      throw new UnauthorizedException('E-mail ou senha inválidos');
    }

    await this.loginGuard.success(user.id, user.tenantId, ip);
    await this.assertTenantActive(user.tenantId, user.id, meta.ip);
    await this.assertRemoteAllowed(user.id, meta.ip);

    if (user.totpEnabled) {
      const mfaToken = await this.jwt.signAsync(
        { sub: user.id, typ: 'mfa', jti: randomUUID() },
        { secret: config.jwtAccessSecret, expiresIn: 300 },
      );
      return { mfaRequired: true as const, mfaToken };
    }
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.login', ip: meta.ip });
    return this.issueSession(user, meta);
  }

  async verifyMfa(mfaToken: string, code: string, meta: SessionMeta): Promise<IssuedSession> {
    let payload: { sub: string; typ: string; jti?: string };
    try {
      payload = await this.jwt.verifyAsync(mfaToken, { secret: config.jwtAccessSecret });
    } catch {
      throw new UnauthorizedException('Sessão de verificação expirada. Faça login novamente.');
    }
    if (payload.typ !== 'mfa' || !payload.jti) throw new UnauthorizedException();
    // Cada etapa de verificação aceita poucas tentativas; a conta inteira também tem um teto,
    // então trocar de IP ou refazer o login não permite chutar os 1 milhão de códigos.
    const perToken = await this.redis.hit(`mfa:try:${payload.jti}`, 600);
    const perUser = await this.redis.hit(`mfa:user:${payload.sub}`, config.lockMinutes * 60);
    if (perToken > config.mfaAttemptsPerLogin) throw new UnauthorizedException('Muitas tentativas. Faça login novamente.');
    if (perUser > config.mfaAttemptsPerAccount) {
      throw new ForbiddenException('Verificação em duas etapas bloqueada temporariamente por excesso de tentativas.');
    }
    const user = await this.users.findOne({
      where: { id: payload.sub, active: true },
      select: sel<User>('id', 'tenantId', 'name', 'email', 'role', 'totpSecret', 'totpEnabled', 'agentStatus', 'tokenVersion', 'permissionsExtra', 'permissionsRevoked'),
    });
    if (!user?.totpSecret || !(await this.checkTotp(user.totpSecret, code))) {
      if (user) await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.mfa_failed', ip: meta.ip });
      throw new UnauthorizedException('Código inválido');
    }
    // Uso único: a mesma etapa de verificação e o mesmo código não abrem uma segunda sessão.
    if (!(await this.redis.once(`mfa:used:${payload.jti}`, 600)) || !(await this.redis.once(`totp:used:${user.id}:${code}`, 120))) {
      throw new UnauthorizedException('Código já utilizado. Aguarde o próximo código.');
    }
    await this.redis.client.del(`mfa:user:${user.id}`);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.login', meta: { mfa: true }, ip: meta.ip });
    return this.issueSession(user, meta);
  }

  /** Troca um refresh token por um novo par. Reuso de token já usado revoga a sessão inteira. */
  async refresh(rawToken: string | undefined, meta: SessionMeta): Promise<IssuedSession> {
    if (!rawToken) throw new UnauthorizedException();
    const stored = await this.refreshTokens.findOneBy({ tokenHash: sha256(rawToken) });
    if (!stored) throw new UnauthorizedException();

    if (stored.revokedAt) {
      // Token já utilizado: possível roubo. Revoga toda a família.
      return this.refreshReuse(stored, meta);
    }
    if (stored.expiresAt < new Date()) throw new UnauthorizedException();

    const user = await this.users.findOneBy({ id: stored.userId, active: true });
    if (!user) throw new UnauthorizedException();

    // Troca atômica: se duas requisições chegam juntas com o mesmo token, só uma consome; a outra é reuso.
    const won = await this.refreshTokens.update({ id: stored.id, revokedAt: IsNull() }, { revokedAt: new Date() });
    if (!won.affected) {
      return this.refreshReuse(stored, meta);
    }
    const issued = await this.issueSession(user, meta, stored.familyId);
    // Reuso detectado enquanto esta renovação estava no meio: a resposta sai, mas a sessão já está encerrada e o
    // token que acabou de nascer também é revogado.
    if (await this.redis.client.exists(revokedSessionKey(stored.familyId))) {
      await this.refreshTokens.update({ familyId: stored.familyId, revokedAt: IsNull() }, { revokedAt: new Date() });
    }
    return issued;
  }

  /** Token já usado apresentado de novo (sinal de roubo): a sessão inteira cai. */
  private async refreshReuse(stored: RefreshToken, meta: SessionMeta): Promise<never> {
    // Marca a sessão como encerrada ANTES de revogar os tokens: uma renovação simultânea enxerga a marca ou é revogada.
    await this.endSession(stored.familyId);
    await this.refreshTokens.update({ familyId: stored.familyId, revokedAt: IsNull() }, { revokedAt: new Date() });
    await this.audit.log({ userId: stored.userId, action: 'auth.refresh_reuse_detected', ip: meta.ip });
    throw new UnauthorizedException();
  }

  async logout(rawToken: string | undefined) {
    if (!rawToken) return;
    const stored = await this.refreshTokens.findOneBy({ tokenHash: sha256(rawToken) });
    if (!stored) return;
    await this.refreshTokens.update({ familyId: stored.familyId, revokedAt: IsNull() }, { revokedAt: new Date() });
    await this.endSession(stored.familyId);
  }

  /** Invalida na hora o token de acesso desta sessão (não só o refresh) e derruba o tempo real dela. */
  private async endSession(familyId: string) {
    await this.redis.client.set(revokedSessionKey(familyId), '1', 'EX', config.accessTokenTtlSeconds + 60);
    this.realtime.disconnectSession(familyId);
  }

  /** O navegador apresentou um refresh token válido deste mesmo usuário? */
  private async isKnownDevice(userId: string, raw?: string) {
    if (!raw || raw.length > 200) return false;
    const t = await this.refreshTokens.findOneBy({ tokenHash: sha256(raw) });
    return !!t && t.userId === userId && !t.revokedAt && t.expiresAt > new Date();
  }

  /** Revoga todas as sessões do usuário (troca de senha, desativação). */
  async revokeAllSessions(userId: string) {
    await this.refreshTokens.update({ userId, revokedAt: IsNull() }, { revokedAt: new Date() });
  }

  async me(user: AuthUser): Promise<PublicUser> {
    const u = await this.users.findOneByOrFail({ id: user.id, tenantId: user.tenantId });
    const tenant = await this.tenants.findOneBy({ id: u.tenantId });
    return { ...this.toPublic(u), tenantName: tenant?.name };
  }

  async changePassword(user: AuthUser, current: string, next: string, ip?: string) {
    const u = await this.users.findOneOrFail({ where: { id: user.id }, select: sel<User>('id', 'passwordHash') });
    await this.assertNotLocked(user);
    if (!(await checkPassword(u.passwordHash, current))) {
      await this.sensitiveFailure(user, 'password', ip);
      throw new BadRequestException('Senha atual incorreta');
    }
    await this.sensitiveSuccess(user);
    await this.users.update(u.id, { passwordHash: await AuthService.hashPassword(next) });
    await this.users.increment({ id: u.id }, 'tokenVersion', 1);
    await this.revokeAllSessions(u.id);
    // A sessão que ainda estiver aberta (inclusive o tempo real) cai na hora, não só quando o token vencer.
    this.verifier.invalidate(u.id);
    this.realtime.disconnectUser(u.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.password_changed', ip });
  }

  // ---------- 2FA ----------

  private async assertPassword(userId: string, password: string) {
    const u = await this.users.findOneOrFail({ where: { id: userId }, select: sel<User>('id', 'passwordHash') });
    if (!(await checkPassword(u.passwordHash, password))) throw new BadRequestException('Senha incorreta');
  }

  async startTotpSetup(user: AuthUser, password: string) {
    await this.assertPassword(user.id, password);
    const u = await this.users.findOneByOrFail({ id: user.id });
    if (u.totpEnabled) throw new BadRequestException('2FA já está ativo');
    const secret = generateSecret();
    await this.users.update(u.id, { totpSecret: encrypt(secret) });
    const uri = generateURI({ issuer: 'OmniDesk', label: u.email, secret });
    return { secret, uri, qrCode: await QRCode.toDataURL(uri) };
  }

  async confirmTotp(user: AuthUser, code: string, ip?: string) {
    const u = await this.users.findOneOrFail({ where: { id: user.id }, select: sel<User>('id', 'totpSecret', 'totpEnabled') });
    if (!u.totpSecret) throw new BadRequestException('Inicie a configuração do 2FA primeiro');
    await this.assertNotLocked(user);
    if (!(await this.checkTotp(u.totpSecret, code))) {
      await this.sensitiveFailure(user, '2fa_enable', ip);
      throw new BadRequestException('Código inválido');
    }
    await this.sensitiveSuccess(user);
    await this.users.update(u.id, { totpEnabled: true });
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.2fa_enabled', ip });
  }

  async disableTotp(user: AuthUser, code: string, password: string, ip?: string) {
    // Sem 2FA a conta perde o acesso remoto: só se desativa pela rede da empresa.
    if (panelZone(ip) === 'remote') throw new ForbiddenException('Desative o 2FA pela rede da empresa: pelo acesso remoto ele é obrigatório.');
    await this.assertPassword(user.id, password);
    const u = await this.users.findOneOrFail({ where: { id: user.id }, select: sel<User>('id', 'totpSecret', 'totpEnabled') });
    if (!u.totpEnabled || !u.totpSecret) throw new BadRequestException('2FA não está ativo');
    await this.assertNotLocked(user);
    if (!(await this.checkTotp(u.totpSecret, code))) {
      await this.sensitiveFailure(user, '2fa_disable', ip);
      throw new BadRequestException('Código inválido');
    }
    // O mesmo código (visto por cima do ombro, por exemplo) não serve duas vezes.
    if (!(await this.redis.once(`totp:used:${u.id}:${code}`, 120))) throw new BadRequestException('Código já utilizado. Aguarde o próximo código.');
    await this.sensitiveSuccess(user);
    await this.users.update(u.id, { totpEnabled: false, totpSecret: null });
    this.verifier.invalidate(u.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.2fa_disabled', ip });
  }

  /**
   * Senha atual e códigos do 2FA pedidos com a sessão já aberta (trocar senha, ligar ou desligar o 2FA).
   * Quem roubou uma sessão não consegue chutar: poucas tentativas erradas por conta e depois espera.
   */
  private async assertNotLocked(user: AuthUser) {
    const fails = Number(await this.redis.client.get(`sens:fail:${user.id}`)) || 0;
    if (fails >= config.sensitiveAttempts) {
      throw new HttpException(`Muitas tentativas erradas. Aguarde ${config.lockMinutes} minutos e tente de novo.`, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async sensitiveFailure(user: AuthUser, kind: string, ip?: string) {
    const n = await this.redis.hit(`sens:fail:${user.id}`, config.lockMinutes * 60);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.sensitive_failed', meta: { kind, attempt: n }, ip });
  }

  private async sensitiveSuccess(user: AuthUser) {
    await this.redis.client.del(`sens:fail:${user.id}`);
  }

  private async checkTotp(encryptedSecret: string, code: string) {
    if (!/^\d{6}$/.test(code)) return false;
    const res = await verifyTotp({ secret: decrypt(encryptedSecret), token: code, epochTolerance: 30 });
    return res.valid;
  }

  // ---------- Tokens ----------

  /** Pela VPN de acesso remoto só entra conta liberada pelo administrador e com 2FA ativo. */
  private async assertRemoteAllowed(userId: string, ip: string | undefined) {
    if (panelZone(ip) !== 'remote') return;
    const u = await this.users.findOne({ where: { id: userId }, select: sel<User>('id', 'tenantId', 'remoteAccess', 'totpEnabled') });
    if (u?.remoteAccess && u.totpEnabled) return;
    await this.audit.log({ tenantId: u?.tenantId ?? null, userId, action: 'auth.remote_denied', ip });
    throw new ForbiddenException(REMOTE_DENIED);
  }

  /** Empresa suspensa pelo administrador da plataforma: ninguém dela entra (só depois de conferir a senha). */
  private async assertTenantActive(tenantId: string, userId: string, ip: string | undefined) {
    const t = await this.tenants.findOne({ where: { id: tenantId }, select: sel<Tenant>('id', 'suspendedAt') });
    if (t && !t.suspendedAt) return;
    await this.audit.log({ tenantId, userId, action: 'auth.tenant_suspended', ip });
    throw new ForbiddenException(TENANT_SUSPENDED);
  }

  private async issueSession(user: User, meta: SessionMeta, familyId: string = randomUUID()): Promise<IssuedSession> {
    await this.assertTenantActive(user.tenantId, user.id, meta.ip);
    await this.assertRemoteAllowed(user.id, meta.ip);
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, tid: user.tenantId, role: user.role, name: user.name, typ: 'access', ver: user.tokenVersion, sid: familyId },
      { secret: config.jwtAccessSecret, expiresIn: config.accessTokenTtlSeconds },
    );
    const refreshToken = randomToken(48);
    await this.refreshTokens.insert({
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      expiresAt: new Date(Date.now() + config.refreshTokenTtlDays * 86_400_000),
      ip: meta.ip?.slice(0, 64) ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
    });
    return { accessToken, refreshToken, user: this.toPublic(user) };
  }

  private toPublic(u: User): PublicUser {
    return { id: u.id, tenantId: u.tenantId, name: u.name, email: u.email, role: u.role, totpEnabled: u.totpEnabled, agentStatus: u.agentStatus, permissions: effectivePermissions(u.role as Role, u.permissionsExtra, u.permissionsRevoked) };
  }
}
