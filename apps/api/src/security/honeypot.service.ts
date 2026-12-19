import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { clientKey } from '../common/ip.js';
import { buildAllowList, ipInList } from '../common/network.js';
import { RedisService } from '../common/redis.service.js';
import { RealtimeService, rooms } from '../realtime/realtime.service.js';

/**
 * Iscas ("honeypots"): coisas que nenhum usuário de verdade toca. Quem toca é scanner ou bot que varre a internet e o GitHub
 * atrás de acessos esquecidos. Ao cair numa isca o IP é bloqueado por um tempo e o administrador é avisado.
 * Isto DETECTA e reage; não substitui as defesas reais (senhas fortes, limites, isolamento, criptografia).
 */
export type HoneypotKind = 'scanner' | 'decoy_login' | 'canary_key';

/**
 * Chave de API de mentira, publicada de propósito (README e documentação da API): bots que coletam chaves `odk_` do GitHub vão tentar usá-la.
 * Nenhuma chave real é igual a esta, porque as reais são sorteadas na criação.
 */
export const CANARY_API_KEYS = ['odk_0000exemplo0000chave0000falsa0000'];

/** Caminhos que só scanners pedem a esta API (ela não tem PHP, WordPress, .env nem painel de banco). */
const SCANNER_PATHS = [
  /^\/\.(env|git|svn|aws|ssh|ds_store|htaccess|htpasswd)/, /^\/wp-(login|admin|content|includes|json)/, /^\/xmlrpc\.php/, /\.php\d?$/,
  /^\/(phpmyadmin|pma|adminer|myadmin)/, /^\/cgi-bin\//, /^\/actuator/, /^\/server-(status|info)/, /^\/vendor\/phpunit/, /^\/boaform\//,
  /^\/(config|configuration|settings|backup|database|dump|db)\.(json|ya?ml|sql|bak|zip|tar|gz|old)$/, /^\/id_rsa/,
];

/** Logins de demonstração que existiam em versões antigas: bots do GitHub ainda os tentam. Montados em partes para não ficarem no código. */
const OLD_DEMO_DOMAIN = '@demo' + '.local';
const TEST_DOMAIN = '@teste' + '.invalid';

const PRIVATE = buildAllowList('private_ranges');
const BAN_MIN = Number(process.env.HONEYPOT_BAN_MINUTES ?? 360);

@Injectable()
export class HoneypotService {
  private readonly logger = new Logger('Honeypot');

  constructor(
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  isScannerPath(path: string) { const p = path.toLowerCase(); return SCANNER_PATHS.some((r) => r.test(p)); }
  isCanaryKey(key: string | undefined) { return !!key && CANARY_API_KEYS.includes(key); }

  /** E-mail de demonstração antigo ou de teste (ou da lista HONEYPOT_EMAILS), para o qual não há usuário ativo. */
  isDecoyEmail(email: string) {
    const e = email.toLowerCase().trim();
    const extra = (process.env.HONEYPOT_EMAILS ?? '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    return e.endsWith(OLD_DEMO_DOMAIN) || e.endsWith(TEST_DOMAIN) || extra.includes(e);
  }

  async isBanned(ip: string | undefined): Promise<boolean> {
    if (!ip || BAN_MIN <= 0) return false;
    try { return (await this.redis.client.exists(`hp:ban:${clientKey(ip)}`)) === 1; } catch { return false; }
  }

  /** Registra a tentativa, bloqueia o IP (menos redes internas) e avisa o administrador, no máximo uma vez a cada 5 minutos por IP. */
  async trip(kind: HoneypotKind, ip: string | undefined, detail: Record<string, unknown> = {}) {
    try {
      const key = clientKey(ip ?? 'desconhecido');
      const internal = ipInList(PRIVATE, ip);
      if (!internal && BAN_MIN > 0) await this.redis.client.set(`hp:ban:${key}`, kind, 'EX', BAN_MIN * 60);
      const first = (await this.redis.client.set(`hp:seen:${key}:${kind}`, '1', 'EX', 300, 'NX')) === 'OK';
      if (!first) return;
      this.logger.warn(`ISCA ${kind} ip=${ip ?? '?'} ${internal ? '(rede interna, sem bloqueio) ' : ''}${JSON.stringify(detail)}`);
      await this.audit.log({ action: `honeypot.${kind}`, ip: ip ?? undefined, meta: { ...detail, banned: !internal && BAN_MIN > 0 } });
      // Só a empresa da plataforma (a primeira) é avisada: o evento é da instalação, não de cada cliente.
      // Scanner de caminho é ruído da internet: só registra. Login de isca e chave falsa são sinais fortes: avisam o administrador.
      if (kind !== 'scanner') {
        const tenants: { id: string }[] = await this.ds.query('SELECT id FROM tenants ORDER BY "createdAt" ASC LIMIT 1');
        this.realtime.toAgents(tenants.map((t) => rooms.supervisors(t.id)), 'security_alert', { kind, ip: ip ?? null, at: new Date().toISOString() });
      }
    } catch (err) {
      this.logger.error(`Falha ao registrar isca: ${(err as Error).message}`);
    }
  }
}
