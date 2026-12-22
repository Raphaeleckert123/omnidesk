import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { sel } from '../common/types.js';
import { config } from '../config.js';
import { Channel, VoiceCall } from '../entities/index.js';
import { AcdStore } from './acd.store.js';
import { AriClient, AriError } from './ari.client.js';
import { SAFE_CONF_VALUE, trunkEndpoint, trunkUris } from './asterisk-config.service.js';
import { failureHint, NORMAL_CAUSES } from './outbound.js';
import { resolveHost } from './trunk-rules.js';

export type LineLevel = 'ok' | 'warn' | 'error' | 'off';
export interface LineState { level: LineLevel; title: string; detail: string | null }
export interface LineStatus extends LineState {
  channelId: string;
  lastInboundAt: string | null;
  /** Ligação de saída dos últimos 7 dias que falhou por algo além de ocupado ou não atender. */
  lastFailure: { at: string; to: string; reason: string } | null;
  /** Ligação recebida que a própria central recusou (teto de chamadas, por exemplo). */
  lastRefused: { at: string; from: string; reason: string } | null;
}

/**
 * O que um Asterisk sabe sobre o tronco. `reach`: resposta da operadora ao teste de contato (SIP OPTIONS).
 * `registration`: 1 registrada, 2 sem sucesso (recusa ou falta de resposta), 0 ou null ainda sem resposta.
 */
export interface TrunkView { reach: 'online' | 'offline' | 'unknown' | 'missing'; registration: number | null | 'unsupported' }

const state = (level: LineLevel, title: string, detail: string | null = null): LineState => ({ level, title, detail });
const CHECK_ADDRESS = 'Confira o endereço, a porta, o transporte (UDP, TCP ou TLS) e o firewall. Com TLS, o certificado da operadora precisa ser válido.';

export function judge(register: boolean, view: TrunkView): LineState {
  if (view.reach === 'missing') return state('warn', 'Linha ainda não carregada no servidor de voz', 'Aguarde alguns segundos e atualize. Se continuar, veja os registros (logs) do Asterisk.');
  if (!register) {
    if (view.reach === 'online') return state('ok', 'A operadora responde', 'Linha sem registro: a operadora reconhece este servidor pelo endereço IP.');
    if (view.reach === 'offline') return state('error', 'A operadora não responde', `${CHECK_ADDRESS} Enquanto ela não responder ao teste de contato, as ligações de saída falham.`);
    return state('warn', 'Testando o contato com a operadora', 'Atualize em um minuto.');
  }
  if (view.registration === 1) {
    return view.reach === 'offline'
      ? state('warn', 'Registrada, mas a operadora não responde ao teste de contato', 'As ligações de saída podem falhar: o servidor de voz só liga por um endereço que responde ao teste (SIP OPTIONS).')
      : state('ok', 'Registrada na operadora');
  }
  if (view.reach === 'offline') return state('error', 'A operadora não responde', CHECK_ADDRESS);
  if (view.registration === 'unsupported') {
    return state('warn', 'O servidor de voz não informa o registro', 'A operadora responde, mas para ver se a linha está registrada é preciso atualizar o container do Asterisk.');
  }
  if (view.registration === 2) {
    return state('error', 'A operadora recusou o registro', 'Confira o usuário e a senha SIP e se a conta está ativa. O servidor de voz tenta de novo sozinho em até 10 minutos; ao salvar um usuário ou senha corrigidos, tenta na hora.');
  }
  return state('warn', 'Aguardando o registro na operadora', 'Se continuar assim, confira o usuário, a senha e o endereço.');
}

const WEIGHT: Record<LineLevel, number> = { off: 0, ok: 1, warn: 2, error: 3 };
/** Falhas de saída gravadas sem código da operadora que também indicam problema. */
const LINE_FAILURES = ['operadora indisponível', 'falha na central', 'falha ao conectar'];

/** Diagnóstico das linhas de telefone: registro e resposta da operadora, e a última ligação que não passou. */
@Injectable()
export class LineStatusService {
  private readonly logger = new Logger(LineStatusService.name);

  constructor(
    private readonly ari: AriClient,
    private readonly store: AcdStore,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(VoiceCall) private readonly calls: Repository<VoiceCall>,
  ) {}

  async status(tenantId: string): Promise<LineStatus[]> {
    const lines = (await this.channels.find({
      where: { tenantId, type: 'voice' }, order: { createdAt: 'ASC' },
      // `secrets` só para saber se há senha: nada dele sai na resposta.
      select: sel<Channel>('id', 'tenantId', 'active', 'settings', 'secrets', 'createdAt'),
    })).filter((c) => !c.settings?.intercom);
    if (!lines.length) return [];
    const nodes = config.voice.enabled ? config.voice.ariUrls.map((_, i) => i) : [];
    const registrations = await Promise.all(nodes.map((node) => this.registrations(node)));
    return Promise.all(lines.map(async (line) => ({
      channelId: line.id,
      ...(await this.lineState(line, registrations)),
      ...(await this.history(line)),
    })));
  }

  /** Situação do registro de cada tronco num Asterisk, pela chave "client_uri|server_uri". */
  private async registrations(node: number): Promise<Map<string, number> | 'unsupported' | null> {
    try {
      const found = new Map<string, number>();
      for (const line of (await this.ari.metrics(node)).split('\n')) {
        const m = /^asterisk_pjsip_outbound_registration_status\{(.*)\}\s+(\d+)/.exec(line);
        if (!m) continue;
        const label = (name: string) => new RegExp(`(?:^|,)${name}="([^"]*)"`).exec(m[1]!)?.[1] ?? '';
        found.set(`${label('username')}|${label('domain')}`, Number(m[2]));
      }
      return found;
    } catch (err) {
      if (err instanceof AriError && err.status === 404) return 'unsupported';
      this.logger.debug(`Métricas do Asterisk ${node} indisponíveis: ${(err as Error).message}`);
      return null;
    }
  }

  private async lineState(line: Channel, registrations: (Map<string, number> | 'unsupported' | null)[]): Promise<LineState> {
    if (!line.active) return state('off', 'Linha desativada');
    const t = line.settings?.trunk;
    if (!t?.host || !SAFE_CONF_VALUE.test(t.host)) return state('error', 'Operadora não configurada', 'Edite a linha e informe o endereço do servidor SIP da operadora.');
    const user = t.username && SAFE_CONF_VALUE.test(t.username) ? t.username : undefined;
    // Sem usuário ou senha o registro nem é gerado (mesma regra da configuração do Asterisk).
    const password = line.secrets ? (JSON.parse(decrypt(line.secrets)) as { sipPassword?: string }).sipPassword : undefined;
    if (t.register && !(user && password && SAFE_CONF_VALUE.test(password))) return state('error', 'Falta o usuário ou a senha SIP', 'O registro está ligado, mas sem os dois ele não é enviado. Edite a linha.');
    if (!registrations.length) return state('off', 'Servidor de voz não configurado');

    const uris = trunkUris({ ...t, username: user });
    const views = await Promise.all(registrations.map(async (found, node) => {
      const reach = await this.reach(node, line.id);
      if (!reach) return null;
      const registration = found === 'unsupported' ? found : found?.get(`${uris.client}|${uris.server}`) ?? null;
      return { node, ...judge(!!t.register, { reach, registration }) };
    }));
    const answered = views.filter((v) => !!v);
    if (!answered.length) return state('error', 'Sem conexão com o servidor de voz', 'O OmniDesk não conseguiu consultar o Asterisk. Confira se ele está no ar.');
    // Com mais de um Asterisk, vale o pior.
    const worst = answered.reduce((a, b) => (WEIGHT[b.level] > WEIGHT[a.level] ? b : a));
    if (worst.level !== 'ok' && !(await resolveHost(t.host)).length) {
      return state('error', 'O endereço da operadora não foi encontrado', `“${t.host}” não resolve no DNS: confira se está escrito certo.`);
    }
    const where = registrations.length > 1 && worst.level !== 'ok' ? ` (servidor de voz ${worst.node + 1})` : '';
    return state(worst.level, worst.title + where, worst.detail);
  }

  private async reach(node: number, channelId: string): Promise<TrunkView['reach'] | null> {
    try {
      const e = await this.ari.request<{ state?: string }>(node, 'GET', `/endpoints/PJSIP/${trunkEndpoint(channelId)}`);
      return e.state === 'online' || e.state === 'offline' ? e.state : 'unknown';
    } catch (err) {
      return err instanceof AriError && err.status === 404 ? 'missing' : null;
    }
  }

  private async history(line: Channel) {
    const where = { tenantId: line.tenantId, channelId: line.id };
    const [inbound, failed, refused] = await Promise.all([
      this.calls.findOne({ where: { ...where, direction: 'in' }, order: { startedAt: 'DESC' } }),
      this.calls.find({
        where: { ...where, direction: 'out', status: 'failed', startedAt: MoreThan(new Date(Date.now() - 7 * 86400_000)) },
        order: { startedAt: 'DESC' }, take: 50,
      }),
      this.store.lineRefusal(line.id),
    ]);
    const bad = failed.find((c) => (c.causeCode == null ? LINE_FAILURES.includes(c.hangupCause ?? '') : !NORMAL_CAUSES.includes(c.causeCode)));
    return {
      lastInboundAt: inbound?.startedAt.toISOString() ?? null,
      lastFailure: bad ? {
        at: bad.startedAt.toISOString(), to: bad.toNumber,
        reason: (bad.causeCode != null && failureHint(bad.causeCode)) || bad.hangupCause || 'não completada',
      } : null,
      lastRefused: refused,
    };
  }
}
