import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { In, Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { sel } from '../common/types.js';
import { config } from '../config.js';
import { Channel, User } from '../entities/index.js';
import { AriClient } from './ari.client.js';

export const CONFIG_FILE = 'pjsip_omnidesk.conf';

/** Nome do ramal do atendente no Asterisk (só letras e números: vai em arquivo de configuração). */
export const agentEndpoint = (userId: string) => `a_${userId.replace(/-/g, '')}`;
/** Nome do tronco SIP de um canal de voz no Asterisk. */
export const trunkEndpoint = (channelId: string) => `t_${channelId.replace(/-/g, '')}`;
export const userIdFromEndpoint = (name: string) => fromHex(name, 'a_');
export const channelIdFromEndpoint = (name: string) => fromHex(name, 't_');

function fromHex(name: string, prefix: string): string | null {
  const m = new RegExp(`^${prefix}([0-9a-f]{32})$`).exec(name);
  if (!m) return null;
  const h = m[1]!;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const SIP_KEY = Buffer.from(hkdfSync('sha256', config.encryptionKey, Buffer.alloc(0), 'omnidesk:ramal-sip:v1', 32));

/**
 * Senha SIP do ramal do atendente. Não fica guardada em lugar nenhum: é derivada da chave mestra, do usuário
 * e da versão de sessão dele. Trocar a senha do painel (ou desativar o usuário) troca a senha do ramal.
 */
export function agentSipPassword(userId: string, tokenVersion: number) {
  return createHmac('sha256', SIP_KEY).update(`${userId}:${tokenVersion}`).digest('base64url').slice(0, 32);
}

/** Valores que vão para o pjsip.conf: nada de quebra de linha, ';' (comentário) ou colchetes (nova seção). */
export const SAFE_CONF_VALUE = /^[^\s;\\[\]"#]{1,120}$/;

interface TrunkSecrets { sipPassword?: string }

/** IP (v4 ou v6) ou faixa CIDR válida. */
export function isIpOrCidr(value: string): boolean {
  const [ip, bits, ...rest] = value.trim().split('/');
  if (rest.length || !ip) return false;
  const v = isIP(ip);
  if (!v) return false;
  if (bits === undefined) return true;
  if (!/^\d{1,3}$/.test(bits)) return false;
  return Number(bits) <= (v === 4 ? 32 : 128);
}

/** Endereços IP de um host (o próprio IP, se já for um). Falha de DNS = nenhum (o tronco fica sem entrada até resolver). */
async function resolveHost(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  try {
    return [...new Set((await lookup(host, { all: true })).map((a) => a.address))];
  } catch {
    return [];
  }
}

/**
 * Gera a configuração dinâmica do Asterisk (troncos das operadoras e ramais WebRTC dos atendentes) num arquivo
 * da pasta compartilhada e manda o Asterisk recarregar o PJSIP. Só regrava quando algo mudou.
 */
@Injectable()
export class AsteriskConfigService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AsteriskConfigService.name);
  private lastHash = '';
  private pending: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  /** Ramais presentes no último arquivo gravado (para gerar de novo quando um atendente novo pede o seu). */
  private endpoints = new Set<string>();

  constructor(
    private readonly ari: AriClient,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  onApplicationBootstrap() {
    if (!this.ari.enabled) return;
    // Asterisk (re)conectado: ele pode ter reiniciado, então recarrega a configuração.
    this.ari.onConnect((node) => void this.sync(true, node));
    // Rede de segurança: confere a cada minuto (usuários criados, desativados, senhas trocadas).
    this.timer = setInterval(() => void this.sync(), 60_000);
    this.timer.unref();
    void this.sync();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  hasEndpoint(name: string) {
    return this.endpoints.has(name);
  }

  /** Agenda uma sincronização (várias chamadas seguidas viram uma só). */
  sync(force = false, onlyNode?: number): Promise<void> {
    if (!this.ari.enabled) return Promise.resolve();
    if (this.pending) {
      this.again = true;
      return this.pending;
    }
    this.pending = (async () => {
      try {
        do {
          this.again = false;
          await this.write(force, onlyNode);
        } while (this.again);
      } catch (err) {
        this.logger.error(`Falha ao gerar a configuração do Asterisk: ${(err as Error).message}`);
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }

  /** Conteúdo do arquivo (também usado nos testes). */
  async render(): Promise<{ text: string; endpoints: Set<string> }> {
    const voice = await this.channels.find({
      where: { type: 'voice', active: true },
      select: sel<Channel>('id', 'tenantId', 'name', 'settings', 'secrets'),
      order: { createdAt: 'ASC' },
    });
    const tenants = [...new Set(voice.map((c) => c.tenantId))];
    const agents = tenants.length
      ? await this.users.find({ where: { tenantId: In(tenants), active: true }, select: sel<User>('id', 'name', 'tokenVersion'), order: { createdAt: 'ASC' } })
      : [];

    const out: string[] = [
      '; Gerado automaticamente pelo OmniDesk. NÃO edite: é regravado a cada mudança de canal de voz ou de usuário.',
      '',
    ];
    const endpoints = new Set<string>();
    /** Quem pode falar SIP com o PABX: IPs das operadoras + redes internas. O resto é recusado (ACL). */
    const permit = new Set<string>(config.voice.trustedNets.filter(isIpOrCidr));
    const trunkOut: string[] = [];

    for (const ch of voice) {
      const t = ch.settings?.trunk;
      if (!t?.host || !SAFE_CONF_VALUE.test(t.host)) continue;
      const secrets: TrunkSecrets = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      const id = trunkEndpoint(ch.id);
      const tls = t.transport === 'tls';
      const port = t.port ?? (tls ? 5061 : 5060);
      const transport = tls ? 'transport-tls' : t.transport === 'tcp' ? 'transport-tcp' : 'transport-udp';
      const uriParams = tls ? ';transport=tls' : t.transport === 'tcp' ? ';transport=tcp' : '';
      const extra = (t.allowedIps ?? []).filter(isIpOrCidr);
      const hostIps = await resolveHost(t.host);
      for (const ip of [...hostIps, ...extra]) permit.add(ip);
      const user = t.username && SAFE_CONF_VALUE.test(t.username) ? t.username : null;
      const password = secrets.sipPassword && SAFE_CONF_VALUE.test(secrets.sipPassword) ? secrets.sipPassword : null;
      const hasAuth = !!(user && password);
      const name = ch.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60);
      endpoints.add(id);
      trunkOut.push(
        `; ---- Tronco do canal "${name}" ----`,
        `[${id}]`, 'type=endpoint', `transport=${transport}`, 'context=omnidesk-entrada', 'disallow=all', 'allow=alaw,ulaw',
        `aors=${id}`, ...(hasAuth ? [`outbound_auth=${id}-auth`] : []),
        ...(user ? [`from_user=${user}`] : []), `from_domain=${t.host}`,
        'direct_media=no', 'tone_zone=br', 'rtp_symmetric=yes', 'force_rport=yes', 'rewrite_contact=yes', 'dtmf_mode=rfc4733',
        'trust_id_inbound=no', 'send_pai=no', 'allow_subscribe=no',
        ...(t.srtp && tls ? ['media_encryption=sdes', 'media_encryption_optimistic=no'] : []), '',
        `[${id}]`, 'type=aor', `contact=sip:${t.host}:${port}${uriParams}`, 'qualify_frequency=60', '',
        `[${id}-ident]`, 'type=identify', `endpoint=${id}`, `match=${t.host}`, ...extra.map((ip) => `match=${ip}`), '',
      );
      if (hasAuth) trunkOut.push(`[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${user}`, `password=${password}`, '');
      if (t.register && hasAuth) {
        trunkOut.push(
          `[${id}-reg]`, 'type=registration', `transport=${transport}`, `outbound_auth=${id}-auth`,
          `server_uri=sip:${t.host}:${port}${uriParams}`, `client_uri=sip:${user}@${t.host}:${port}${uriParams}`, `contact_user=${user}`,
          'retry_interval=60', 'forbidden_retry_interval=600', 'fatal_retry_interval=600', 'max_retries=10000', 'expiration=300',
          'line=yes', `endpoint=${id}`, '',
        );
      }
    }

    // ACL global do PJSIP: pedidos SIP (INVITE, REGISTER...) de qualquer outro IP são recusados antes de olhar
    // usuário e senha. Tentativas de fora ficam no log de segurança (o fail2ban bloqueia quem insiste).
    out.push(
      '; ---- Quem pode falar SIP com o PABX ----',
      '[omnidesk-acl]', 'type=acl', 'deny=0.0.0.0/0.0.0.0', 'deny=::/0', ...[...permit].sort().map((ip) => `permit=${ip}`), '',
      ...trunkOut,
    );

    // Domínio no "From" das chamadas para os ramais. Sem ele o Asterisk usa o nome da máquina, que pode começar
    // com número (ex.: id de container) e o softphone do navegador recusa o convite por não ser um domínio válido.
    const fromDomain = /^([a-z0-9-]{1,63}\.)*[a-z][a-z0-9-]{0,62}$/i.test(config.voice.sipDomain) ? config.voice.sipDomain : 'omnidesk';
    for (const u of agents) {
      const id = agentEndpoint(u.id);
      endpoints.add(id);
      const display = u.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60) || 'Atendente';
      out.push(
        `[${id}]`, 'type=endpoint', 'transport=transport-ws', 'webrtc=yes', 'context=omnidesk-agentes', 'disallow=all', 'allow=alaw,ulaw',
        `auth=${id}-auth`, `aors=${id}`, `callerid="${display}" <${id}>`, 'allow_subscribe=no', 'device_state_busy_at=1',
        `from_domain=${fromDomain}`, '',
        `[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${id}`, `password=${agentSipPassword(u.id, u.tokenVersion)}`, '',
        `[${id}]`, 'type=aor', 'max_contacts=1', 'remove_existing=yes', 'qualify_frequency=0', '',
      );
    }
    return { text: out.join('\n'), endpoints };
  }

  private async write(force: boolean, onlyNode?: number) {
    const { text, endpoints } = await this.render();
    const hash = createHash('sha256').update(text).digest('hex');
    const file = join(config.voice.configDir, CONFIG_FILE);
    let onDisk = '';
    try { onDisk = createHash('sha256').update(await readFile(file, 'utf8')).digest('hex'); } catch { /* ainda não existe */ }
    if (hash !== onDisk) {
      await mkdir(config.voice.configDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      // 0600: tem senhas de tronco e de ramal. Asterisk e API rodam com o mesmo usuário (uid 1000).
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, file);
    } else if (!force && hash === this.lastHash) {
      this.endpoints = endpoints;
      return;
    }
    this.lastHash = hash;
    this.endpoints = endpoints;
    const nodes = onlyNode !== undefined ? [onlyNode] : config.voice.ariUrls.map((_, i) => i);
    for (const node of nodes) {
      for (const mod of ['res_pjsip.so', 'res_pjsip_outbound_registration.so']) {
        try {
          await this.ari.request(node, 'PUT', `/asterisk/modules/${mod}`);
        } catch (err) {
          this.logger.warn(`Não foi possível recarregar ${mod} no Asterisk ${node}: ${(err as Error).message}`);
        }
      }
    }
    this.logger.log(`Configuração do Asterisk atualizada (${endpoints.size} troncos/ramais)`);
  }
}
