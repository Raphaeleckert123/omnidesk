import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RedisService } from '../common/redis.service.js';
import { config } from '../config.js';
import { isForbiddenAddress, isPrivateAddress, resolveHost } from './trunk-rules.js';

/**
 * Ponte de conversa: nasce no modo de mixagem e não troca mais. Numa ponte "mixing" comum o Asterisk muda de modo quando
 * entra o terceiro participante (o gravador) e um lado recém-atendido podia parar de receber áudio (ligação muda; com o
 * jitter buffer, cerca de 1 em cada 7 ligações de saída nos testes com Asterisk real).
 * "video_sfu" é a forma que a ARI oferece de fixar o modo; as chamadas não têm vídeo.
 */
export const TALK_BRIDGE = 'mixing,video_sfu';

/** Depois de quanto tempo do fim da ligação a gravação é buscada no Asterisk (se o aviso de "pronta" não chegou). */
export const RECORDING_COLLECT_MS = Number(process.env.VOIP_COLLECT_MS) || 3_000;

/** Evento recebido do Asterisk (Stasis). `node` = índice do servidor Asterisk que o enviou. */
export interface AriEvent {
  type: string;
  node: number;
  timestamp?: string;
  application?: string;
  args?: string[];
  channel?: AriChannel;
  peer?: AriChannel;
  digit?: string;
  recording?: { name: string; state: string; duration?: number; cause?: string; target_uri?: string };
  playback?: { id: string; state: string; target_uri?: string; media_uri?: string };
  endpoint?: { technology: string; resource: string; state: string };
  cause?: number;
  cause_txt?: string;
}

export interface AriChannel {
  id: string;
  name: string;
  state: string;
  caller?: { name?: string; number?: string };
  connected?: { name?: string; number?: string };
  dialplan?: { context?: string; exten?: string };
}

export class AriError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Handler = (e: AriEvent) => void | Promise<void>;
/** Um aparelho registrou, voltou a responder ou sumiu: de quem é (aor), de onde veio (uri) e como está. */
type ContactHandler = (c: { aor: string; uri: string; status: string }) => void | Promise<void>;

const LEADER_KEY = 'voice:ari:leader';
const LEADER_TTL_MS = 15_000;

/**
 * Cliente da ARI (REST + WebSocket de eventos) do Asterisk.
 *
 * Escala: os comandos REST podem sair de qualquer instância da API. Os eventos chegam por WebSocket e só a
 * instância "líder" (trava com prazo no Redis) se conecta, para cada evento ser tratado uma vez só. Se a líder
 * cair, outra assume em até 15 s. Vários servidores Asterisk (ARI_URL com vírgulas) são atendidos ao mesmo tempo.
 */
@Injectable()
export class AriClient implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AriClient.name);
  private readonly instanceId = randomUUID();
  private readonly sockets: (WebSocket | null)[] = config.voice.ariUrls.map(() => null);
  /** Segunda conexão, só para saber de onde os telefones de mesa registram (não se mistura com os eventos das chamadas). */
  private readonly watchers: (WebSocket | null)[] = config.voice.ariUrls.map(() => null);
  private readonly watchDevices = config.voice.deviceNets.length > 0 && !config.voice.sipProxy;
  private contactHandlers: ContactHandler[] = [];
  private readonly connectedNodes = new Set<number>();
  private handlers: Handler[] = [];
  private onConnectHandlers: ((node: number) => void)[] = [];
  private leaderTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  isLeader = false;

  constructor(private readonly redis: RedisService) {}

  get enabled() {
    return config.voice.enabled;
  }

  get nodeCount() {
    return config.voice.ariUrls.length;
  }

  /** Algum servidor Asterisk conectado (vale para a instância líder; nas outras, consulta o Redis). */
  async connected(): Promise<boolean> {
    if (!this.enabled) return false;
    if (this.isLeader) return this.connectedNodes.size > 0;
    return (await this.redis.client.get('voice:ari:connected')) === '1';
  }

  onEvent(h: Handler) {
    this.handlers.push(h);
  }

  onContact(h: ContactHandler) {
    this.contactHandlers.push(h);
  }

  /** Chamado quando a instância conecta (ou reconecta) a um Asterisk: hora de reenviar configuração. */
  onConnect(h: (node: number) => void) {
    this.onConnectHandlers.push(h);
  }

  /** A porta de controle do Asterisk manda em toda a telefonia: avisa se estiver num endereço público sem HTTPS. */
  private async warnIfExposed() {
    for (const raw of config.voice.ariUrls) {
      const url = new URL(raw);
      if (url.protocol === 'https:') continue;
      const ips = await resolveHost(url.hostname.replace(/^\[|\]$/g, ''));
      if (ips.some((ip) => !isPrivateAddress(ip) && !isForbiddenAddress(ip))) {
        this.logger.error(`ARI em endereço público sem HTTPS (${url.hostname}): quem alcançar essa porta controla a telefonia. Use a rede interna ou uma VPN.`);
      }
    }
  }

  onApplicationBootstrap() {
    if (!this.enabled) return;
    void this.warnIfExposed().catch(() => undefined);
    void this.electLeader();
    this.leaderTimer = setInterval(() => void this.electLeader(), 5_000);
  }

  async onApplicationShutdown() {
    this.stopping = true;
    if (this.leaderTimer) clearInterval(this.leaderTimer);
    for (const ws of [...this.sockets, ...this.watchers]) ws?.close();
    if (this.isLeader) {
      await this.redis.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, LEADER_KEY, this.instanceId,
      ).catch(() => undefined);
    }
  }

  private async electLeader() {
    try {
      // Renova se já for a líder; senão tenta assumir.
      const renewed = await this.redis.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0",
        1, LEADER_KEY, this.instanceId, LEADER_TTL_MS,
      );
      const leader = renewed === 1 || (await this.redis.client.set(LEADER_KEY, this.instanceId, 'PX', LEADER_TTL_MS, 'NX')) === 'OK';
      if (leader && !this.isLeader) {
        this.isLeader = true;
        this.logger.log('Esta instância recebe os eventos do Asterisk');
        config.voice.ariUrls.forEach((_, i) => { this.openSocket(i); this.openWatcher(i); });
      } else if (!leader && this.isLeader) {
        this.isLeader = false;
        this.logger.warn('Perdeu a liderança dos eventos do Asterisk');
        [...this.sockets, ...this.watchers].forEach((ws) => ws?.close());
      }
      if (this.isLeader) await this.redis.client.set('voice:ari:connected', this.connectedNodes.size > 0 ? '1' : '0', 'PX', LEADER_TTL_MS);
    } catch (err) {
      this.logger.warn(`Eleição da instância de voz falhou: ${(err as Error).message}`);
    }
  }

  private connect(node: number, app: string) {
    const base = config.voice.ariUrls[node]!.replace(/^http/, 'ws');
    const key = encodeURIComponent(`${config.voice.ariUser}:${config.voice.ariPassword}`);
    return new WebSocket(`${base}/ari/events?app=${app}&subscribeAll=false&api_key=${key}`);
  }

  private openWatcher(node: number, attempt = 0) {
    if (!this.watchDevices || this.stopping || !this.isLeader || this.watchers[node]) return;
    const app = `${config.voice.app}-aparelhos`;
    const ws = this.connect(node, app);
    this.watchers[node] = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      // Primeiro o filtro: sem ele, a assinatura traria também cada passo de cada ligação dos ramais.
      void this.request(node, 'PUT', `/applications/${app}/eventFilter`, {}, { allowed: [{ type: 'ContactStatusChange' }] })
        .then(() => this.request(node, 'POST', `/applications/${app}/subscription`, { eventSource: 'endpoint:PJSIP' }))
        .catch((err) => this.logger.warn(`Endereço dos telefones de mesa indisponível: ${(err as Error).message}`));
    };
    ws.onmessage = (msg) => {
      let e: { type?: string; contact_info?: { aor?: string; uri?: string; contact_status?: string } };
      try { e = JSON.parse(String(msg.data)); } catch { return; }
      const c = e.contact_info;
      if (e.type !== 'ContactStatusChange' || !c?.aor || !c.uri) return;
      for (const h of this.contactHandlers) {
        Promise.resolve(h({ aor: c.aor, uri: c.uri, status: c.contact_status ?? '' })).catch((err) => this.logger.error(`Erro tratando o endereço de um aparelho: ${(err as Error).message}`));
      }
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      this.watchers[node] = null;
      setTimeout(() => this.openWatcher(node, opened ? 0 : attempt + 1), opened ? 1_000 : Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))).unref();
    };
  }

  private openSocket(node: number, attempt = 0) {
    if (this.stopping || !this.isLeader || this.sockets[node]) return;
    const ws = this.connect(node, config.voice.app);
    this.sockets[node] = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.connectedNodes.add(node);
      this.logger.log(`Asterisk ${node} conectado (ARI)`);
      void this.redis.client.set('voice:ari:connected', '1', 'PX', LEADER_TTL_MS);
      for (const h of this.onConnectHandlers) h(node);
    };
    ws.onmessage = (msg) => {
      let e: AriEvent;
      try { e = { ...JSON.parse(String(msg.data)), node }; } catch { return; }
      for (const h of this.handlers) {
        Promise.resolve(h(e)).catch((err) => this.logger.error(`Erro tratando ${e.type}: ${(err as Error).message}`));
      }
    };
    ws.onerror = () => undefined;
    ws.onclose = () => {
      this.sockets[node] = null;
      this.connectedNodes.delete(node);
      if (opened) this.logger.warn(`Asterisk ${node} desconectado; tentando de novo`);
      const wait = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
      setTimeout(() => this.openSocket(node, opened ? 0 : attempt + 1), opened ? 1_000 : wait).unref();
    };
  }

  /** Chamada REST à ARI. Devolve JSON, texto vazio ou o arquivo (Buffer) conforme a resposta. */
  async request<T = unknown>(node: number, method: string, path: string, query: Record<string, string | number | boolean | undefined> = {}, body?: unknown): Promise<T> {
    const url = new URL(`${config.voice.ariUrls[node] ?? config.voice.ariUrls[0]}/ari${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    const auth = Buffer.from(`${config.voice.ariUser}:${config.voice.ariPassword}`).toString('base64');
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Basic ${auth}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text;
      try { const j = JSON.parse(text); msg = j.message ?? j.error ?? text; } catch { /* texto puro */ }
      throw new AriError(res.status, `ARI ${method} ${path}: ${res.status} ${msg}`.slice(0, 300));
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) return (await res.json()) as T;
    const buf = Buffer.from(await res.arrayBuffer());
    return (type.startsWith('audio/') || type.includes('octet-stream') ? buf : buf.toString('utf8')) as T;
  }

  /**
   * Métricas do Asterisk (formato Prometheus), no mesmo servidor interno e com a mesma senha da ARI: é por
   * elas que se sabe se uma linha está registrada na operadora (a ARI não informa).
   */
  async metrics(node: number): Promise<string> {
    const auth = Buffer.from(`${config.voice.ariUser}:${config.voice.ariPassword}`).toString('base64');
    const res = await fetch(`${config.voice.ariUrls[node] ?? config.voice.ariUrls[0]}/metrics`, {
      headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new AriError(res.status, `Métricas do Asterisk: ${res.status}`);
    return res.text();
  }

  /** Versão "não importa se falhar" (desligar canal que já caiu, parar áudio que já terminou...). */
  async quiet(node: number, method: string, path: string, query: Record<string, string | number | boolean | undefined> = {}) {
    try {
      await this.request(node, method, path, query);
      return true;
    } catch {
      return false;
    }
  }
}
