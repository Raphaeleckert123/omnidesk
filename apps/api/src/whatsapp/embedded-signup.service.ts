import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomInt } from 'node:crypto';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt, randomToken } from '../common/crypto.js';
import { sel, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel } from '../entities/index.js';
import { API_VERSION, GRAPH_URL, WhatsAppClient, type WhatsAppSecrets } from './whatsapp.client.js';

export interface SignupInput {
  code: string;
  phoneNumberId: string;
  wabaId: string;
  name?: string;
  /** PIN da confirmação em duas etapas, quando o número já tinha um. */
  pin?: string;
}

type Secrets = WhatsAppSecrets & { twoStepPin?: string };

/**
 * Conexão rápida do WhatsApp (Embedded Signup da Meta).
 * O administrador faz login no Facebook dentro do painel e escolhe a conta e o número; a Meta devolve
 * um código de uso único. Aqui o código vira um token de acesso da empresa, o número é conferido,
 * registrado na Cloud API e o webhook deste canal é inscrito, tudo sem copiar e colar IDs e tokens.
 */
@Injectable()
export class EmbeddedSignupService {
  private readonly logger = new Logger(EmbeddedSignupService.name);

  constructor(
    private readonly whatsapp: WhatsAppClient,
    private readonly audit: AuditService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
  ) {}

  get enabled() {
    const m = config.meta;
    return !!(m.appId && m.appSecret && m.signupConfigId);
  }

  /** Dados públicos que o painel precisa para abrir a janela da Meta (o app secret nunca sai do servidor). */
  publicConfig() {
    if (!this.enabled) return { enabled: false as const };
    return { enabled: true as const, appId: config.meta.appId!, configId: config.meta.signupConfigId!, graphVersion: API_VERSION };
  }

  async connect(user: AuthUser, input: SignupInput, ip?: string) {
    if (!this.enabled) throw new BadRequestException('A conexão rápida do WhatsApp não está configurada neste servidor.');
    const token = await this.exchangeCode(input.code);

    // O número precisa pertencer à conta (WABA) que a pessoa autorizou com esse token.
    const phones = await this.whatsapp
      .graph<{ data?: { id: string; display_phone_number?: string; verified_name?: string }[] }>(token, `${encodeURIComponent(input.wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`)
      .catch((e: Error) => { throw new BadRequestException(`A Meta não liberou a conta do WhatsApp escolhida: ${e.message}`); });
    const phone = phones.data?.find((p) => p.id === input.phoneNumberId);
    if (!phone) throw new BadRequestException('O número escolhido não pertence à conta do WhatsApp autorizada. Tente conectar de novo.');

    // Vale para a instalação inteira entre canais conectados pelo Facebook (é por eles que o webhook do app entrega).
    // Canal manual de outra empresa com o mesmo ID não conta: senão bastaria digitar o número alheio para bloqueá-lo.
    const taken = await this.channels.createQueryBuilder('c')
      .where(`c.type = 'whatsapp' AND c.settings->>'phoneNumberId' = :id AND (c.tenantId = :tenant OR c.settings->>'onboarding' = 'embedded')`, { id: input.phoneNumberId, tenant: user.tenantId })
      .getOne();
    if (taken) throw new ConflictException('Este número de WhatsApp já está conectado a um canal.');

    const display = phone.display_phone_number?.trim();
    const secrets: Secrets = { accessToken: token, verifyToken: randomToken(18), twoStepPin: input.pin ?? String(randomInt(0, 1_000_000)).padStart(6, '0') };
    const ch = await this.channels.save(this.channels.create({
      tenantId: user.tenantId, type: 'whatsapp', publicKey: randomToken(24),
      name: (input.name?.trim() || `WhatsApp ${display ?? phone.verified_name ?? ''}`).trim().slice(0, 80),
      settings: { phoneNumberId: input.phoneNumberId, wabaId: input.wabaId, onboarding: 'embedded', ...(display ? { displayPhone: display } : {}), departmentMenu: true },
      secrets: encrypt(JSON.stringify(secrets)),
    }));

    const warnings = await this.finishSetup(ch, secrets, ['subscribe', 'register']);
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'channel.create', entity: 'channel', entityId: ch.id,
      meta: { type: 'whatsapp', via: 'embedded_signup', pending: ch.settings.setupPending ?? [] }, ip,
    });
    return { channelId: ch.id, warnings };
  }

  /** Tenta de novo as etapas que falharam (ex.: o número já tinha PIN de confirmação em duas etapas). */
  async retry(user: AuthUser, channelId: string, pin?: string, ip?: string) {
    const ch = await this.channels.findOne({
      where: { id: channelId, tenantId: user.tenantId, type: 'whatsapp' },
      select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets', 'createdAt'),
    });
    if (!ch || ch.settings?.onboarding !== 'embedded') throw new NotFoundException('Canal não encontrado');
    const secrets: Secrets = ch.secrets ? JSON.parse(decrypt(ch.secrets)) : {};
    if (pin) secrets.twoStepPin = pin;
    const steps = ch.settings.setupPending?.length ? ch.settings.setupPending : (['subscribe', 'register'] as const);
    const warnings = await this.finishSetup(ch, secrets, [...steps]);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'channel.update', entity: 'channel', entityId: ch.id, meta: { via: 'embedded_signup_retry', pending: ch.settings.setupPending ?? [] }, ip });
    return { warnings };
  }

  private async finishSetup(ch: Channel, secrets: Secrets, steps: ('register' | 'subscribe')[]) {
    const token = secrets.accessToken!;
    const pending: ('register' | 'subscribe')[] = [];
    const warnings: string[] = [];

    if (steps.includes('subscribe')) {
      // A Meta chama a URL do webhook na hora para conferir o token, por isso o canal já precisa existir.
      try {
        await this.whatsapp.graph(token, `${encodeURIComponent(ch.settings.wabaId!)}/subscribed_apps`, {
          method: 'POST',
          body: JSON.stringify({ override_callback_uri: `${config.publicApiUrl}/api/webhooks/whatsapp/${ch.publicKey}`, verify_token: secrets.verifyToken }),
        });
      } catch (e) {
        pending.push('subscribe');
        warnings.push(`Não foi possível ligar o recebimento de mensagens (webhook): ${(e as Error).message}. Confira se o endereço público da API (PUBLIC_API_URL) está acessível pela internet com HTTPS e tente de novo.`);
      }
    }
    if (steps.includes('register')) {
      try {
        await this.whatsapp.graph(token, `${encodeURIComponent(ch.settings.phoneNumberId!)}/register`, {
          method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', pin: secrets.twoStepPin }),
        });
      } catch (e) {
        pending.push('register');
        warnings.push(`Não foi possível ativar o número na Cloud API: ${(e as Error).message}. Se o número já tinha PIN de confirmação em duas etapas, informe-o e tente de novo.`);
      }
    }
    if (warnings.length) this.logger.warn(`Conexão rápida do canal ${ch.id} com pendências: ${pending.join(', ')}`);

    ch.settings = { ...ch.settings, setupPending: pending };
    if (!pending.length) delete ch.settings.setupPending;
    ch.secrets = encrypt(JSON.stringify(secrets));
    await this.channels.save(ch);
    return warnings;
  }

  /** Troca o código de uso único da Meta por um token de acesso da empresa (feito só no servidor, com o app secret). */
  private async exchangeCode(code: string): Promise<string> {
    const url = new URL(`${GRAPH_URL}/${API_VERSION}/oauth/access_token`);
    url.searchParams.set('client_id', config.meta.appId!);
    url.searchParams.set('client_secret', config.meta.appSecret!);
    url.searchParams.set('code', code);
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { access_token?: string; error?: { message?: string } } | undefined;
    if (!res?.ok || !data?.access_token) {
      throw new BadRequestException(`A Meta recusou a autorização${data?.error?.message ? ` (${data.error.message})` : ''}. Clique em "Conectar com o Facebook" de novo.`);
    }
    return data.access_token;
  }
}
