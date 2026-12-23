import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { In, Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { sel } from '../common/types.js';
import { config } from '../config.js';
import { Channel, User } from '../entities/index.js';
import { AriClient } from './ari.client.js';
import { numberInFrom } from './caller-number.js';
import { deviceNetAllowed, isForbiddenAddress, isPrivateAddress, resolveHost, tooBroad } from './trunk-rules.js';

export const CONFIG_FILE = 'pjsip_omnidesk.conf';
export const DIALPLAN_FILE = 'extensions_omnidesk.conf';
/** Número do primeiro ramal de cada empresa. */
const FIRST_EXTENSION = 1001;

/** Nome do ramal do atendente no Asterisk (só letras e números: vai em arquivo de configuração). */
/** Nada de transferir por SIP (REFER) e ligação sem áudio nenhum por minutos cai sozinha. */
const HARDENING = ['allow_transfer=no', 'rtp_timeout=120', 'rtp_timeout_hold=900'];
export const agentEndpoint = (userId: string) => `a_${userId.replace(/-/g, '')}`;
/** Ramal do mesmo atendente no telefone de mesa ou ATA (SIP comum, sem WebRTC). */
export const deskEndpoint = (userId: string) => `d_${userId.replace(/-/g, '')}`;
/** Redes de onde os aparelhos podem registrar. Com Kamailio na frente o recurso ainda não existe. */
export const deskNets = () => (config.voice.sipProxy ? [] : config.voice.deviceNets.filter(deviceNetAllowed));
/** Nome do tronco SIP de um canal de voz no Asterisk. */
export const trunkEndpoint = (channelId: string) => `t_${channelId.replace(/-/g, '')}`;

/** Endereços SIP do tronco, exatamente como o Asterisk os conhece (o registro é identificado por eles). */
export function trunkUris(t: { host: string; port?: number; transport?: string; username?: string }) {
  const tls = t.transport === 'tls';
  const port = t.port ?? (tls ? 5061 : 5060);
  const params = tls ? ';transport=tls' : t.transport === 'tcp' ? ';transport=tcp' : '';
  return { server: `sip:${t.host}:${port}${params}`, client: `sip:${t.username ?? ''}@${t.host}:${port}${params}` };
}

/** No arquivo de configuração o ";" começa um comentário: sem o "\\" o Asterisk perde o ";transport=tls". */
const confValue = (v: string) => v.replace(/;/g, '\\;');
/**
 * Tempo de validade do registro, um pouco diferente para cada usuário e senha. O Asterisk só refaz o registro na hora
 * quando o próprio bloco de registro muda, e trocar a senha mexe em outro: assim, salvar a correção já tenta de novo.
 */
const registrationExpiry = (user: string, password: string) =>
  300 + (createHmac('sha256', SIP_KEY).update(`registro:${user}:${password}`).digest().readUInt16BE(0) % 120);
/** Nome do interfone (linha interna, sem operadora) de um canal de voz no Asterisk. */
export const intercomEndpoint = (channelId: string) => `i_${channelId.replace(/-/g, '')}`;
/** Número interno que identifica o interfone nas telas (6 dígitos fixos por canal). */
export const intercomNumber = (channelId: string) => `9${String(parseInt(channelId.slice(0, 8), 16) % 100_000).padStart(5, '0')}`;
export const userIdFromEndpoint = (name: string) => fromHex(name, 'a_') ?? fromHex(name, 'd_');
/** Dono do telefone de mesa que abriu este canal (null se o canal é de outra coisa). */
export const deskUserId = (chan: { name: string }) => fromHex(/^PJSIP\/(.+)-[0-9a-f]+$/.exec(chan.name)?.[1] ?? '', 'd_');
export const channelIdFromEndpoint = (name: string) => fromHex(name, 't_') ?? fromHex(name, 'i_');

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

/** Senha SIP do telefone de mesa: derivada da chave mestra e do sorteio guardado no usuário (gerar outro troca a senha). */
export function deskSipPassword(userId: string, deskKey: string) {
  return createHmac('sha256', SIP_KEY).update(`mesa:${userId}:${deskKey}`).digest('base64url').slice(0, 24);
}

/** Senha SIP do interfone: derivada da chave mestra e da chave pública do canal. Só permite chamar a própria fila. */
export function intercomSipPassword(channelId: string, publicKey: string) {
  return createHmac('sha256', SIP_KEY).update(`interfone:${channelId}:${publicKey}`).digest('base64url').slice(0, 32);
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

  /** Ramal onde o atendente recebe ligações agora: o do navegador ou o do aparelho de mesa. */
  async endpointFor(userId: string): Promise<string> {
    if (!deskNets().length) return agentEndpoint(userId);
    const u = await this.users.findOne({ where: { id: userId }, select: { id: true, voiceDevice: true } });
    return u?.voiceDevice === 'desk' ? deskEndpoint(userId) : agentEndpoint(userId);
  }

  /** O que a central disca para tocar o atendente. O aparelho de mesa registra direto no Asterisk. */
  async dialFor(userId: string): Promise<string> {
    const endpoint = await this.endpointFor(userId);
    return endpoint === deskEndpoint(userId) ? `PJSIP/${endpoint}` : config.voice.agentDial.replace('{endpoint}', endpoint);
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

  /**
   * Número do ramal de cada usuário da empresa: 1001, 1002... pela ordem de cadastro. Usuários nunca são apagados
   * (só desativados), então o número não muda.
   */
  async extensions(tenantId: string): Promise<Map<string, string>> {
    const all = await this.users.find({ where: { tenantId }, select: sel<User>('id'), order: { createdAt: 'ASC', id: 'ASC' } });
    return new Map(all.map((u, i) => [u.id, String(FIRST_EXTENSION + i)]));
  }

  /** Conteúdo dos arquivos (também usado nos testes). */
  async render(): Promise<{ text: string; dialplan: string; endpoints: Set<string>; operators: string[] }> {
    // Empresa suspensa sai inteira da central: sem tronco, sem ramais e sem ligação para fora.
    const suspended: { id: string }[] = await this.channels.query('SELECT id FROM tenants WHERE "suspendedAt" IS NOT NULL');
    const off = new Set(suspended.map((t) => t.id));
    const voice = (await this.channels.find({
      where: { type: 'voice', active: true },
      select: sel<Channel>('id', 'tenantId', 'name', 'publicKey', 'settings', 'secrets'),
      order: { createdAt: 'ASC' },
    })).filter((c) => !off.has(c.tenantId));
    const tenants = [...new Set(voice.map((c) => c.tenantId))];
    const agents = tenants.length
      ? await this.users.find({ where: { tenantId: In(tenants), active: true }, select: sel<User>('id', 'tenantId', 'name', 'tokenVersion', 'deskKey', 'deskLocked', 'deskKnownIp'), order: { createdAt: 'ASC' } })
      : [];

    const out: string[] = [
      '; Gerado automaticamente pelo OmniDesk. NÃO edite: é regravado a cada mudança de canal de voz ou de usuário.',
      '',
    ];
    const endpoints = new Set<string>();
    const extensions = new Map<string, string>();
    for (const t of tenants) for (const [id, n] of await this.extensions(t)) extensions.set(id, n);
    const internal = (tenantId: string) => `omnidesk-ramais-${tenantId.replace(/-/g, '')}`;
    const deskContext = (tenantId: string) => `omnidesk-mesa-${tenantId.replace(/-/g, '')}`;
    const dialplan = ['; Gerado automaticamente pelo OmniDesk. NÃO edite.', ''];
    for (const t of tenants) {
      dialplan.push(
        `[${internal(t)}]`,
        ...agents.filter((u) => u.tenantId === t).flatMap((u) => [
          // Passa pela central (ARI): ela confere a empresa, chama o colega, grava e registra no histórico.
          `exten => ${extensions.get(u.id)},1,Stasis(${config.voice.app},int,${extensions.get(u.id)})`, ' same => n,Hangup()',
        ]),
        'exten => h,1,NoOp(Fim da chamada)', '',
      );
      // Telefone de mesa e ATA também ligam para fora: 8 dígitos ou mais vão para a central, que aplica as mesmas
      // regras do botão Ligar (o Asterisk nunca disca sozinho). Número curto (190, 4004 sem DDD...) não passa.
      if (deskNets().length) {
        dialplan.push(
          `[${deskContext(t)}]`, `include => ${internal(t)}`,
          `exten => _[0-9+]XXXXXX.,1,Stasis(${config.voice.app},ext,\${FILTER(0-9+,\${EXTEN})})`, ' same => n,Hangup()', '',
        );
      }
    }
    /**
     * Quem pode falar SIP com o PABX: IPs das operadoras + redes internas. O resto é recusado (ACL).
     * Com Kamailio, o IP da operadora chega num cabeçalho: se qualquer máquina da rede interna pudesse falar com o
     * Asterisk, forjaria o cabeçalho e passaria por qualquer tronco. Por isso entra só o proxy.
     */
    const proxy = config.voice.sipProxy;
    const trusted = proxy && !config.voice.trustedNetsSet ? ['127.0.0.1'] : config.voice.trustedNets;
    const permit = new Set<string>(trusted.filter(isIpOrCidr));
    const devices = deskNets();
    for (const net of devices) permit.add(net);
    if (config.voice.deviceNets.length > devices.length && !proxy) this.logger.warn('VOIP_DEVICE_NETS: entrada ignorada (rede ampla demais ou endereço inválido)');
    const operators = new Set<string>(); // nunca banidas pelo firewall (um IP forjado derrubaria o telefone)
    // Nem os telefones de mesa: um aparelho com a senha antiga, ou travado em outro endereço, insiste sozinho e derrubaria
    // os vizinhos que saem pelo mesmo IP. As senhas são sorteadas pela central: não há o que adivinhar.
    for (const net of devices.filter(isPrivateAddress)) operators.add(net);
    if (devices.length) for (const u of agents) if (u.deskKey && u.deskKnownIp && isIP(u.deskKnownIp)) operators.add(u.deskKnownIp);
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
      // Com Kamailio, o Asterisk fala com a operadora através dele (UDP na rede interna) e ele leva até a
      // operadora pelo transporte configurado (inclusive TLS).
      const transport = proxy ? 'transport-udp' : tls ? 'transport-tls' : t.transport === 'tcp' ? 'transport-tcp' : 'transport-udp';
      const uris = trunkUris({ ...t, username: t.username && SAFE_CONF_VALUE.test(t.username) ? t.username : undefined });
      // Cadastros antigos com faixa aberta ou endereço do próprio servidor são ignorados aqui também.
      const extra = (t.allowedIps ?? []).filter((ip) => isIpOrCidr(ip) && !tooBroad(ip) && !isForbiddenAddress(ip));
      const hostIps = (await resolveHost(t.host)).filter((ip) => !isForbiddenAddress(ip) || config.voice.trunkAllow.includes(ip));
      for (const ip of [...hostIps, ...extra]) operators.add(ip);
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
        // identify_by=ip: o tronco não pede senha na entrada, então só vale o endereço da operadora (ou o cabeçalho do
        // Kamailio). O padrão do Asterisk também aceita pelo nome, e o nome (t_<id do canal>) não é segredo.
        `[${id}]`, 'type=endpoint', `transport=${transport}`, 'context=omnidesk-entrada', 'identify_by=ip', 'disallow=all', 'allow=alaw,ulaw,g722',
        `aors=${id}`, ...(hasAuth ? [`outbound_auth=${id}-auth`] : []),
        // from_user passa por cima do número: na linha que manda o número no From, a conta fica só no Contact.
        ...(user ? [numberInFrom(t) ? `contact_user=${user}` : `from_user=${user}`] : []), `from_domain=${t.host}`,
        'direct_media=no', ...HARDENING, 'tone_zone=br', 'rtp_symmetric=yes', 'force_rport=yes', 'rewrite_contact=yes', 'dtmf_mode=rfc4733',
        'trust_id_inbound=no', 'send_pai=no', 'allow_subscribe=no', ...viaProxy,
        ...(t.srtp && tls ? ['media_encryption=sdes', 'media_encryption_optimistic=no'] : []), '',
        `[${id}]`, 'type=aor', `contact=${confValue(uris.server)}`, 'qualify_frequency=60', ...viaProxy, '',
        ...identify,
      );
      if (hasAuth) trunkOut.push(`[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${user}`, `password=${password}`, '');
      if (t.register && hasAuth) {
        trunkOut.push(
          `[${id}-reg]`, 'type=registration', `transport=${transport}`, `outbound_auth=${id}-auth`,
          `server_uri=${confValue(uris.server)}`, `client_uri=${confValue(uris.client)}`, `contact_user=${user}`,
          'retry_interval=60', 'forbidden_retry_interval=600', 'fatal_retry_interval=600', 'max_retries=10000', `expiration=${registrationExpiry(user!, password!)}`,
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
        ...HARDENING, 'disallow=all', `allow=${await this.agentCodecs()}`, 'aors=kamailio', 'allow_subscribe=no', `from_domain=${fromDomain}`, '',
        '[kamailio]', 'type=aor', `contact=sip:${proxy}`, 'qualify_frequency=0', '',
      );
      for (const u of agents) endpoints.add(agentEndpoint(u.id));
      return { text: out.join('\n'), dialplan: dialplan.join('\n'), endpoints, operators: [...operators].sort() };
    }
    // Interfones: só chamam (não registram nem recebem) e só alcançam a fila do próprio canal.
    for (const ch of voice.filter((c) => c.settings?.intercom)) {
      const id = intercomEndpoint(ch.id);
      endpoints.add(id);
      const display = ch.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60) || 'Interfone';
      out.push(
        `; ---- Interfone "${display}" ----`,
        `[${id}]`, 'type=endpoint', 'transport=transport-ws', 'webrtc=yes', 'context=omnidesk-entrada', ...HARDENING, 'disallow=all', `allow=${await this.agentCodecs()}`,
        `auth=${id}-auth`, `callerid="${display}" <${intercomNumber(ch.id)}>`, 'trust_id_inbound=no', 'allow_subscribe=no', `from_domain=${fromDomain}`, '',
        `[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${id}`, `password=${intercomSipPassword(ch.id, ch.publicKey)}`, '',
      );
    }
    const agentAllow = `allow=${await this.agentCodecs()}`;
    for (const u of agents) {
      const id = agentEndpoint(u.id);
      endpoints.add(id);
      const display = u.name.replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 60) || 'Atendente';
      out.push(
        `[${id}]`, 'type=endpoint', 'transport=transport-ws', 'webrtc=yes', `context=${internal(u.tenantId)}`, ...HARDENING, 'disallow=all', agentAllow,
        `auth=${id}-auth`, `aors=${id}`, `callerid="${display}" <${extensions.get(u.id)}>`, 'trust_id_inbound=no', 'allow_subscribe=no', 'device_state_busy_at=1',
        `from_domain=${fromDomain}`, '',
        `[${id}-auth]`, 'type=auth', 'auth_type=userpass', `username=${id}`, `password=${agentSipPassword(u.id, u.tokenVersion)}`, '',
        `[${id}]`, 'type=aor', 'max_contacts=1', 'remove_existing=yes', 'qualify_frequency=0', '',
      );
      // Telefone de mesa / ATA: mesmo atendente, SIP comum pela rede informada. Travado, só entra vindo do endereço habitual.
      if (!devices.length || !u.deskKey) continue;
      const desk = deskEndpoint(u.id);
      endpoints.add(desk);
      const lock = u.deskLocked && u.deskKnownIp && isIP(u.deskKnownIp) ? ['deny=0.0.0.0/0.0.0.0', 'deny=::/0', `permit=${u.deskKnownIp}`] : [];
      out.push(
        `[${desk}]`, 'type=endpoint', 'transport=transport-udp', `context=${deskContext(u.tenantId)}`, ...lock, ...HARDENING, 'disallow=all', 'allow=alaw,ulaw,g722',
        `auth=${desk}-auth`, `aors=${desk}`, `callerid="${display}" <${extensions.get(u.id)}>`, 'trust_id_inbound=no', 'allow_subscribe=no', 'device_state_busy_at=1',
        'direct_media=no', 'rtp_symmetric=yes', 'force_rport=yes', 'rewrite_contact=yes', 'dtmf_mode=rfc4733', `from_domain=${fromDomain}`, '',
        `[${desk}-auth]`, 'type=auth', 'auth_type=userpass', `username=${desk}`, `password=${deskSipPassword(u.id, u.deskKey)}`, '',
        `[${desk}]`, 'type=aor', 'max_contacts=1', 'remove_existing=yes', 'qualify_frequency=30', '',
      );
    }
    return { text: out.join('\n'), dialplan: dialplan.join('\n'), endpoints, operators: [...operators].sort() };
  }

  /** Lista lida pelo fail2ban (pasta separada: ele não precisa ver a configuração, que tem senhas). */
  private async writeOperators(ips: string[]) {
    const dir = join(config.voice.configDir, '..', 'allow');
    const file = join(dir, 'operadoras.txt');
    const content = `${ips.filter(isIpOrCidr).join('\n')}\n`;
    try {
      if ((await readFile(file, 'utf8').catch(() => null)) === content) return;
      await mkdir(dir, { recursive: true });
      await writeFile(`${file}.tmp`, content, { mode: 0o644 });
      await rename(`${file}.tmp`, file);
    } catch (err) {
      this.logger.warn(`Lista de operadoras para o firewall não foi gravada: ${(err as Error).message}`);
    }
  }

  private async write(force: boolean, onlyNode?: number) {
    const { text, dialplan, endpoints, operators } = await this.render();
    await this.writeOperators(operators);
    const hash = createHash('sha256').update(text).update(dialplan).digest('hex');
    let changed = false;
    for (const [name, content] of [[CONFIG_FILE, text], [DIALPLAN_FILE, dialplan]] as const) {
      const file = join(config.voice.configDir, name);
      const onDisk = await readFile(file, 'utf8').catch(() => null); // null = ainda não existe
      if (onDisk === content) continue;
      changed = true;
      await mkdir(config.voice.configDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      // 0600: tem senhas de tronco e de ramal. Asterisk e API rodam com o mesmo usuário (uid 1000).
      await writeFile(tmp, content, { mode: 0o600 });
      await rename(tmp, file);
    }
    if (!changed && !force && hash === this.lastHash) {
      this.endpoints = endpoints;
      return;
    }
    this.lastHash = hash;
    this.endpoints = endpoints;
    const nodes = onlyNode !== undefined ? [onlyNode] : config.voice.ariUrls.map((_, i) => i);
    for (const node of nodes) {
      for (const mod of ['pbx_config.so', 'res_pjsip.so', 'res_pjsip_outbound_registration.so']) {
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
