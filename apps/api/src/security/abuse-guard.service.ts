import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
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
export const STALE_API_KEYS = ['odk_' + 'k3Vx9QmT2wLpZ7aRb4NcYh8DsJf1UeGt'];

/** Caminhos que não existem nesta API e só aparecem em varreduras. */
const PROBE_PATHS = [
  /^\/\.(env|git|svn|aws|ssh|ds_store|htaccess|htpasswd)/, /^\/wp-(login|admin|content|includes|json)/, /^\/xmlrpc\.php/, /\.php\d?$/,
  /^\/(phpmyadmin|pma|adminer|myadmin)/, /^\/cgi-bin\//, /^\/actuator/, /^\/server-(status|info)/, /^\/vendor\/phpunit/, /^\/boaform\//,
  /^\/(config|configuration|settings|backup|database|dump|db)\.(json|ya?ml|sql|bak|zip|tar|gz|old)$/, /^\/id_rsa/,
];

/** Domínios de contas antigas ou de teste que não existem em produção. Montados em partes para não ficarem no código. */
const OLD_DEMO_DOMAIN = '@demo' + '.local';
const TEST_DOMAIN = '@teste' + '.invalid';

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
