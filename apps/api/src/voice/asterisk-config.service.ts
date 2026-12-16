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

/**
 * Senha temporária do ramal no Kamailio (módulo auth_ephemeral): usuário "validade:ramal" e senha
 * base64(HMAC-SHA1(segredo, usuário)). O Kamailio confere sem perguntar nada à API.
 */
export function kamailioCredentials(endpoint: string, nowSec = Math.floor(Date.now() / 1000)) {
  const authorizationUser = `${nowSec + config.voice.kamailioCredentialTtlSec}:${endpoint}`;
  const password = createHmac('sha1', config.voice.kamailioSecret).update(authorizationUser).digest('base64');
  return { authorizationUser, password };
}

/**
 * Com Kamailio na frente, o Asterisk vê todo mundo vindo do Kamailio; o IP real da operadora chega no cabeçalho
 * X-OmniDesk-Src. Vira o valor do match_header: IP exato, ou expressão regular para faixas (CIDR) IPv4.
 */
export function sourceHeaderMatch(ipOrCidr: string): string | null {
  const [ip, bits] = ipOrCidr.split('/');
  if (!ip || !isIP(ip)) return null;
  if (bits === undefined || (isIP(ip) === 4 && bits === '32') || (isIP(ip) === 6 && bits === '128')) return ip;
  if (isIP(ip) !== 4) return null;
  const n = Number(bits);
  if (!Number.isInteger(n) || n < 8 || n > 32) return null;
  const oct = ip.split('.').map(Number);
  const parts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const keep = Math.max(0, Math.min(8, n - i * 8));
    if (keep === 8) parts.push(String(oct[i]));
    else if (keep === 0) parts.push('[0-9]{1,3}');
    else {
      const lo = oct[i]! & (0xff << (8 - keep)) & 0xff;
      const hi = lo + (1 << (8 - keep)) - 1;
      parts.push(`(${Array.from({ length: hi - lo + 1 }, (_, k) => lo + k).join('|')})`);
    }
  }
  return `/^${parts.join('\\.')}$/`;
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
  /**
   * Codecs dos ramais (navegador). Opus é o melhor para internet (banda larga, corrige perda de pacotes), mas o
   * Asterisk só converte Opus para o telefone da operadora se o módulo codec_opus estiver carregado em TODOS os
   * servidores; senão a chamada não teria como ser convertida. G.722 (banda larga) sempre existe no Asterisk.
   */
  private opusCache: { at: number; ok: boolean } | null = null;
  async agentCodecs(): Promise<string> {
    const now = Date.now();
    if (!this.opusCache || now - this.opusCache.at > 5 * 60_000) {
      let ok = config.voice.ariUrls.length > 0;
      for (let node = 0; ok && node < config.voice.ariUrls.length; node++) {
        try {
          const mod = await this.ari.request<{ status?: string }>(node, 'GET', '/asterisk/modules/codec_opus.so');
          ok = mod?.status === 'Running';
        } catch {
          ok = false;
        }
      }
      this.opusCache = { at: now, ok };
    }
    return this.opusCache.ok ? 'opus,g722,alaw,ulaw' : 'g722,alaw,ulaw';
  }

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
    const proxy = config.voice.sipProxy;
    if (proxy) {
      // O Kamailio é quem fala SIP com o Asterisk: precisa estar na ACL (rede interna ou o IP dele).
      const host = proxy.replace(/:\d+$/, '');
      for (const ip of isIP(host) ? [host] : await resolveHost(host)) permit.add(ip);
    }
    const trunkOut: string[] = [];

    for (const ch of voice) {
      const t = ch.settings?.trunk;
      if (!t?.host || !SAFE_CONF_VALUE.test(t.host)) continue;
      const secrets: TrunkSecrets = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
      const id = trunkEndpoint(ch.id);
      const tls = t.transport === 'tls';
      const port = t.port ?? (tls ? 5061 : 5060);
      // Com Kamailio, o Asterisk fala com a operadora através dele (UDP na rede interna) e ele leva até a
      // operadora pelo transporte configurado (inclusive TLS).
      const transport = proxy ? 'transport-udp' : tls ? 'transport-tls' : t.transport === 'tcp' ? 'transport-tcp' : 'transport-udp';
      const uriParams = tls ? ';transport=tls' : t.transport === 'tcp' ? ';transport=tcp' : '';
      const extra = (t.allowedIps ?? []).filter(isIpOrCidr);
      const hostIps = await resolveHost(t.host);
      if (!proxy) for (const ip of [...hostIps, ...extra]) permit.add(ip);
      const viaProxy = proxy ? [`outbound_proxy=sip:${proxy}\\;lr`] : [];
      const identify = proxy
        ? [...new Set([...hostIps, ...extra])].map(sourceHeaderMatch).filter((m): m is string => !!m)
          .flatMap((m, i) => [`[${id}-ident${i}]`, 'type=identify', `endpoint=${id}`, `match_header=X-OmniDesk-Src: ${m}`, ''])
        : [`[${id}-ident]`, 'type=identify', `endpoint=${id}`, `match=${t.host}`, ...extra.map((ip) => `match=${ip}`), ''];
      const user = t.username && SAFE_CONF_VALUE.test(t.username) ? t.username : null;
      const password = secrets.sipPassword && SAFE_CONF_VALUE.test(secrets.sipPassword) ? secrets.sipPassword : null;
      const hasAuth = !!(user && password);
      const name = ch.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60);
      endpoints.add(id);
      trunkOut.push(
        `; ---- Tronco do canal "${name}" ----`,
        `[${id}]`, 'type=endpoint', `transport=${transport}`, 'context=omnidesk-entrada', 'disallow=all', 'allow=alaw,ulaw,g722',
        `aors=${id}`, ...(hasAuth ? [`outbound_auth=${id}-auth`] : []),
        ...(user ? [`from_user=${user}`] : []), `from_domain=${t.host}`,
        'direct_media=no', 'tone_zone=br', 'rtp_symmetric=yes', 'force_rport=yes', 'rewrite_contact=yes', 'dtmf_mode=rfc4733',
        'trust_id_inbound=no', 'send_pai=no', 'allow_subscribe=no', ...viaProxy,
        ...(t.srtp && tls ? ['media_encryption=sdes', 'media_encryption_optimistic=no'] : []), '',
        `[${id}]`, 'type=aor', `contact=sip:${t.host}:${port}${uriParams}`, 'qualify_frequency=60', ...viaProxy, '',
        ...identify,
      );
      if (hasAuth) trunkOut.push(`[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${user}`, `password=${password}`, '');
      if (t.register && hasAuth) {
        trunkOut.push(
          `[${id}-reg]`, 'type=registration', `transport=${transport}`, `outbound_auth=${id}-auth`,
          `server_uri=sip:${t.host}:${port}${uriParams}`, `client_uri=sip:${user}@${t.host}:${port}${uriParams}`, `contact_user=${user}`,
          'retry_interval=60', 'forbidden_retry_interval=600', 'fatal_retry_interval=600', 'max_retries=10000', 'expiration=300',
          'line=yes', `endpoint=${id}`, ...viaProxy, '',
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
    if (proxy) {
      // Ramais registram no Kamailio; o Asterisk liga para eles por este ponto (WebRTC até o navegador).
      endpoints.add('kamailio');
      out.push(
        '; ---- Kamailio (ramais dos atendentes) ----',
        '[kamailio]', 'type=endpoint', 'transport=transport-udp', 'webrtc=yes', 'context=omnidesk-agentes',
        'disallow=all', `allow=${await this.agentCodecs()}`, 'aors=kamailio', 'allow_subscribe=no', `from_domain=${fromDomain}`, '',
        '[kamailio]', 'type=aor', `contact=sip:${proxy}`, 'qualify_frequency=0', '',
      );
      for (const u of agents) endpoints.add(agentEndpoint(u.id));
      return { text: out.join('\n'), endpoints };
    }
    const agentAllow = `allow=${await this.agentCodecs()}`;
    for (const u of agents) {
      const id = agentEndpoint(u.id);
      endpoints.add(id);
      const display = u.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60) || 'Atendente';
      out.push(
        `[${id}]`, 'type=endpoint', 'transport=transport-ws', 'webrtc=yes', 'context=omnidesk-agentes', 'disallow=all', agentAllow,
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
