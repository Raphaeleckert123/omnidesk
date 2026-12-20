import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decoySecret } from '../common/crypto.js';
import { clientKey } from '../common/ip.js';
import { buildAllowList, ipInList } from '../common/network.js';
import { RedisService } from '../common/redis.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

/**
 * Sinais de abuso: acessos que nenhum usuário legítimo faz (varredura de caminhos, credenciais antigas ou inexistentes).
 * O IP é bloqueado por um tempo e o administrador é avisado. Não substitui as defesas reais (senhas fortes, limites, isolamento, criptografia).
 */
export type AbuseSignal = 'probe' | 'stale_login' | 'stale_key';

/** Chaves de API que nunca existiram nesta instalação mas aparecem em varreduras. Montada em partes para não ficar como texto único no código. */
export const STALE_API_KEYS = ['odk_' + 'k3Vx9QmT2wLpZ7aRb4NcYh8DsJf1UeGt', 'odk_' + decoySecret('api-key', 32)];

/** Caminhos que não existem nesta API e só aparecem em varreduras. */
const PROBE_PATHS = [
  /^\/\.(env|git|svn|aws|ssh|ds_store|htaccess|htpasswd)/, /^\/wp-(login|admin|content|includes|json)/, /^\/xmlrpc\.php/, /\.php\d?$/,
  /^\/(phpmyadmin|pma|adminer|myadmin)/, /^\/cgi-bin\//, /^\/actuator/, /^\/server-(status|info)/, /^\/vendor\/phpunit/, /^\/boaform\//,
  /^\/(config|configuration|settings|backup|database|dump|db)\.(json|ya?ml|sql|bak|zip|tar|gz|old)$/, /^\/id_rsa/,
];

/** Domínios de contas antigas ou de teste que não existem em produção. Montados em partes para não ficarem no código. */
const OLD_DEMO_DOMAIN = '@demo' + '.local';
const TEST_DOMAIN = '@teste' + '.invalid';

/** Arquivos que a varredura procura e que respondemos como se existissem, com conteúdo plausível e credenciais que só existem aqui. */
const DECOY_FILES: Array<{ match: RegExp; type: string; body: () => string }> = [
  {
    match: /^\/(api\/)?\.env(\.(local|production|prod|backup|bak|old))?$/,
    type: 'text/plain; charset=utf-8',
    body: () => [
      'NODE_ENV=production', 'PORT=3001',
      `DATABASE_URL=postgres://omnidesk:${decoySecret('db', 20)}@db:5432/omnidesk`,
      `REDIS_URL=redis://:${decoySecret('redis', 20)}@redis:6379`,
      `JWT_ACCESS_SECRET=${decoySecret('jwt', 48)}`,
      `DATA_ENCRYPTION_KEY=${decoySecret('enc', 43)}=`,
      `OMNIDESK_API_KEY=odk_${decoySecret('api-key', 32)}`,
      'ADMIN_EMAIL=admin' + OLD_DEMO_DOMAIN, `ADMIN_PASSWORD=${decoySecret('admin', 14)}`, '',
    ].join('\n'),
  },
  { match: /^\/\.git\/HEAD$/, type: 'text/plain; charset=utf-8', body: () => 'ref: refs/heads/main\n' },
  {
    match: /^\/\.git\/config$/, type: 'text/plain; charset=utf-8',
    body: () => '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = https://github.com/suaempresa/atendimento.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n',
  },
];

const PRIVATE = buildAllowList('private_ranges');
const BAN_MIN = Number(process.env.ABUSE_BAN_MINUTES ?? 360);

@Injectable()
export class AbuseGuardService {
  private readonly logger = new Logger('AbuseGuard');

  constructor(
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  /** Conteúdo de isca para o caminho (arquivo de configuração que "existe"), ou null. */
  decoyFor(path: string): { type: string; body: string } | null {
    const p = path.toLowerCase();
    const d = DECOY_FILES.find((f) => f.match.test(p));
    return d ? { type: d.type, body: d.body() } : null;
  }

  private tarpitting = 0;
  /** Quem foi sinalizado não recebe recusa: a resposta demora e vem como um 404 qualquer (a varredura gasta tempo e não sabe que foi pega). */
  async tarpit() {
    const max = Number(process.env.ABUSE_TARPIT_MS ?? 4000);
    if (max <= 0 || this.tarpitting >= 300) return;
    this.tarpitting++;
    try { await new Promise((r) => setTimeout(r, max / 2 + Math.random() * (max / 2))); } finally { this.tarpitting--; }
  }

  isProbePath(path: string) { const p = path.toLowerCase(); return PROBE_PATHS.some((r) => r.test(p)); }
  isStaleKey(key: string | undefined) { return !!key && STALE_API_KEYS.includes(key); }

  /** E-mail de conta antiga ou de teste (ou da lista ABUSE_STALE_EMAILS), para o qual não há usuário ativo. */
  isStaleLogin(email: string) {
    const e = email.toLowerCase().trim();
    const extra = (process.env.ABUSE_STALE_EMAILS ?? '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    return e.endsWith(OLD_DEMO_DOMAIN) || e.endsWith(TEST_DOMAIN) || extra.includes(e);
  }

  async isBanned(ip: string | undefined): Promise<boolean> {
    if (!ip || BAN_MIN <= 0) return false;
    try { return (await this.redis.client.exists(`hp:ban:${clientKey(ip)}`)) === 1; } catch { return false; }
  }

  /** Registra a tentativa, bloqueia o IP (menos redes internas) e avisa o administrador, no máximo uma vez a cada 5 minutos por IP. */
  async trip(kind: AbuseSignal, ip: string | undefined, detail: Record<string, unknown> = {}) {
    try {
      const key = clientKey(ip ?? 'desconhecido');
      const internal = ipInList(PRIVATE, ip);
      if (!internal && BAN_MIN > 0) await this.redis.client.set(`hp:ban:${key}`, kind, 'EX', BAN_MIN * 60);
      const first = (await this.redis.client.set(`hp:seen:${key}:${kind}`, '1', 'EX', 300, 'NX')) === 'OK';
      if (!first) return;
      this.logger.warn(`SINAL ${kind} ip=${ip ?? '?'} ${internal ? '(rede interna, sem bloqueio) ' : ''}${JSON.stringify(detail)}`);
      await this.audit.log({ action: `abuse.${kind}`, ip: ip ?? undefined, meta: { ...detail, banned: !internal && BAN_MIN > 0 } });
      // Só a empresa da plataforma (a primeira) é avisada: o evento é da instalação, não de cada cliente.
      // Varredura de caminho é ruído da internet: só registra. Login antigo e chave inexistente são sinais fortes: avisam o administrador.
      if (kind !== 'probe') {
        const tenants: { id: string }[] = await this.ds.query('SELECT id FROM tenants ORDER BY "createdAt" ASC LIMIT 1');
        this.realtime.toAgents(tenants.map((t) => rooms.supervisors(t.id)), 'security_alert', { kind, ip: ip ?? null, at: new Date().toISOString() });
      }
    } catch (err) {
      this.logger.error(`Falha ao registrar sinal de abuso: ${(err as Error).message}`);
    }
  }
}
