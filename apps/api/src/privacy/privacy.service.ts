import { BadRequestException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { normalizePhone, phoneKey } from '../common/phone.js';
import { RedisService } from '../common/redis.service.js';
import type { AuthUser } from '../common/types.js';
import { protocolOf } from '../conversations/conversation-view.js';
import { MessagingService } from '../conversations/messaging.service.js';
import {
  Campaign, CampaignListRow, CampaignSend, Channel, Contact, Conversation, ConversationReview, Customer, Department, InternalCall, Media, Message, Tag, Tenant, User, VoiceCall,
} from '../entities/index.js';
import type { PrivacySettings } from '../entities/tenant.entity.js';
import { MediaService } from '../media/media.service.js';
import { VoiceService } from '../voice/voice.service.js';

export const DEFAULT_PRIVACY: PrivacySettings = { conversationDays: 0, recordingDays: 0, mediaDays: 0, anonymizeContacts: false };
export const privacyOf = (raw?: Partial<PrivacySettings> | null): PrivacySettings => ({ ...DEFAULT_PRIVACY, ...(raw ?? {}) });

/** Nome que fica no lugar do titular depois da anonimização. */
export const ANON_NAME = 'Titular anonimizado';
const PURGED_ANON = 'Conteúdo apagado a pedido do titular (LGPD).';
const PURGED_RETENTION = 'Conteúdo apagado pelo prazo de guarda da empresa (LGPD).';
const MEDIA_GONE = '📎 Anexo apagado pelo prazo de guarda.';
const TICK_MS = 60 * 60_000;
const BATCH = 200;
const DAY = 86_400_000;

/** Quem é o titular: um cliente cadastrado (com todos os contatos ligados a ele) ou um contato solto. */
export interface Subject { customerId?: string; contactId?: string }

/** LGPD: relatório dos dados do titular, anonimização e prazos de guarda. */
@Injectable()
export class PrivacyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('LGPD');
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly media: MediaService,
    private readonly messaging: MessagingService,
    private readonly voice: VoiceService,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(Media) private readonly medias: Repository<Media>,
    @InjectRepository(ConversationReview) private readonly reviews: Repository<ConversationReview>,
    @InjectRepository(VoiceCall) private readonly calls: Repository<VoiceCall>,
    @InjectRepository(InternalCall) private readonly internalCalls: Repository<InternalCall>,
    @InjectRepository(CampaignSend) private readonly sends: Repository<CampaignSend>,
    @InjectRepository(CampaignListRow) private readonly listRows: Repository<CampaignListRow>,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async settingsOf(tenantId: string): Promise<PrivacySettings> {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    return privacyOf(t.settings?.privacy);
  }

  // ================= Titular =================

  private async resolve(tenantId: string, s: Subject): Promise<{ customer: Customer | null; contacts: Contact[]; phones: string[]; keys: string[] }> {
    let customer: Customer | null = null;
    let contacts: Contact[] = [];
    if (s.customerId) {
      customer = await this.customers.findOneBy({ id: s.customerId, tenantId });
      if (!customer) throw new NotFoundException('Cliente não encontrado');
      contacts = await this.contacts.findBy({ tenantId, customerId: customer.id });
    } else if (s.contactId) {
      const c = await this.contacts.findOneBy({ id: s.contactId, tenantId });
      if (!c) throw new NotFoundException('Contato não encontrado');
      // Contato ligado a um cliente: o titular é o cliente (com todos os contatos dele).
      if (c.customerId) return this.resolve(tenantId, { customerId: c.customerId });
      contacts = [c];
    } else {
      throw new BadRequestException('Informe o cliente ou o contato');
    }
    const phones = [...new Set([customer?.phone, ...contacts.map((c) => c.phone ?? (c.channelType === 'whatsapp' ? c.externalId : null))]
      .map((p) => normalizePhone(p)).filter((p): p is string => !!p))];
    const keys = [...new Set(phones.map((p) => phoneKey(p)!).filter(Boolean))];
    return { customer, contacts, phones, keys };
  }

  /** Relatório com os dados pessoais do titular (art. 18 da LGPD): cadastro, contatos, conversas, ligações e campanhas. */
  async export(user: AuthUser, s: Subject, ip?: string) {
    const { customer, contacts, keys } = await this.resolve(user.tenantId, s);
    const contactIds = contacts.map((c) => c.id);
    const convs = contactIds.length
      ? await this.conversations.find({ where: { tenantId: user.tenantId, contactId: In(contactIds) }, order: { createdAt: 'ASC' } })
      : [];
    const convIds = convs.map((c) => c.id);
    const [msgs, medias, channels, departments, users, tags, calls, sends] = await Promise.all([
      convIds.length ? this.messages.find({ where: { conversationId: In(convIds), internal: false }, order: { createdAt: 'ASC' } }) : [],
      convIds.length ? this.medias.findBy({ conversationId: In(convIds) }) : [],
      this.messages.manager.findBy(Channel, { tenantId: user.tenantId }),
      this.messages.manager.findBy(Department, { tenantId: user.tenantId }),
      this.messages.manager.findBy(User, { tenantId: user.tenantId }),
      customer?.tagIds.length ? this.messages.manager.findBy(Tag, { tenantId: user.tenantId, id: In(customer.tagIds) }) : [],
      contactIds.length ? this.calls.find({ where: { tenantId: user.tenantId, contactId: In(contactIds) }, order: { startedAt: 'ASC' } }) : [],
      this.campaignSends(user.tenantId, customer?.id ?? null, keys),
    ]);
    const nameOf = <T extends { id: string; name: string }>(list: T[], id: string | null) => (id ? list.find((x) => x.id === id)?.name ?? null : null);
    const mediaOf = new Map(medias.map((m) => [m.id, m]));
    const who = (m: Message) => (m.senderType === 'contact' ? 'cliente' : m.senderType === 'agent' ? 'atendente' : m.senderType === 'bot' ? 'atendimento automático' : 'sistema');
    const campaigns = sends.length ? await this.messages.manager.findBy(Campaign, { id: In([...new Set(sends.map((x) => x.campaignId))]) }) : [];

    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'privacy.export', entity: customer ? 'customer' : 'contact', entityId: customer?.id ?? contacts[0]!.id, ip, meta: { conversations: convs.length } });
    return {
      geradoEm: new Date().toISOString(),
      observacao: 'Dados pessoais tratados pela empresa sobre o titular (LGPD, art. 18). Notas internas da equipe não fazem parte deste relatório.',
      cliente: customer && {
        nome: customer.name, documento: customer.document, telefone: customer.phone, etiquetas: tags.map((t) => t.name),
        naoReceberCampanhas: customer.optOut, cadastradoEm: customer.createdAt,
      },
      contatos: contacts.map((c) => ({
        canal: c.channelType, identificador: c.externalId, nome: c.name, email: c.email, telefone: c.phone, primeiroContato: c.createdAt,
      })),
      atendimentos: convs.map((c) => ({
        protocolo: protocolOf(c), canal: nameOf(channels, c.channelId), setor: nameOf(departments, c.departmentId), atendente: nameOf(users, c.assignedUserId),
        situacao: c.status, inicio: c.createdAt, fim: c.closedAt, conteudoApagadoEm: c.purgedAt,
        pesquisaSatisfacao: c.csatScore != null ? { nota: c.csatScore, comentario: c.csatComment } : null,
        resumo: c.aiInsights?.summary ?? null,
        mensagens: msgs.filter((m) => m.conversationId === c.id).map((m) => {
          const f = m.mediaId ? mediaOf.get(m.mediaId) : undefined;
          return {
            em: m.createdAt, de: who(m), nome: m.senderType === 'contact' ? null : m.senderName, tipo: m.type, texto: m.body || null,
            ...(f ? { anexo: { arquivo: f.fileName, tipo: f.mimeType, tamanho: f.size, transcricao: f.transcript } } : {}),
          };
        }),
      })),
      ligacoes: calls.map((c) => ({
        sentido: c.direction === 'in' ? 'recebida' : 'feita', de: c.fromNumber, para: c.toNumber, inicio: c.startedAt, fim: c.endedAt,
        conversaSegundos: c.talkSeconds, situacao: c.status, gravada: !!c.recordingMediaId,
      })),
      campanhas: sends.map((x) => ({
        campanha: campaigns.find((c) => c.id === x.campaignId)?.name ?? null, telefone: x.phone, situacao: x.status, enviadaEm: x.sentAt, respondidaEm: x.repliedAt, texto: x.body,
      })),
    };
  }

  private async campaignSends(tenantId: string, customerId: string | null, keys: string[]) {
    if (!customerId && !keys.length) return [];
    const where = [
      ...(customerId ? [{ tenantId, customerId }] : []),
      ...(keys.length ? [{ tenantId, phoneKey: In(keys) }] : []),
    ];
    return this.sends.find({ where, order: { createdAt: 'ASC' }, take: 5000 });
  }

  /**
   * Anonimiza o titular: apaga mensagens, anexos, gravações, transcrições e análises das conversas dele,
   * troca nome e identificadores dos contatos, tira o número das ligações e campanhas e exclui o cadastro de cliente.
   * Os números (protocolo, datas, tempos, notas) ficam para os relatórios, sem ligação com a pessoa.
   */
  async anonymize(user: AuthUser, s: Subject, ip?: string) {
    const { customer, contacts, phones, keys } = await this.resolve(user.tenantId, s);
    const contactIds = contacts.map((c) => c.id);
    const convs = contactIds.length ? await this.conversations.findBy({ tenantId: user.tenantId, contactId: In(contactIds) }) : [];
    let files = 0;
    for (const c of convs) {
      if (c.status !== 'closed') {
        await this.conversations.update(c.id, { status: 'closed', closedAt: new Date(), csatStep: null });
        c.status = 'closed';
      }
      files += await this.purgeConversation(c, PURGED_ANON);
    }
    for (const c of contacts) {
      await this.contacts.update(c.id, { name: ANON_NAME, email: null, phone: null, externalId: `anon-${c.id}`, customerId: null });
    }
    if (contactIds.length) {
      await this.calls.update({ tenantId: user.tenantId, contactId: In(contactIds), direction: 'in' }, { fromNumber: 'anonimizado' });
      await this.calls.update({ tenantId: user.tenantId, contactId: In(contactIds), direction: 'out' }, { toNumber: 'anonimizado' });
      await this.voice.forgetCallbacks(user.tenantId, contactIds);
    }
    // Campanhas: envios (pelo cliente ou pelo telefone) e linhas das listas importadas.
    const sends = await this.campaignSends(user.tenantId, customer?.id ?? null, keys);
    for (const x of sends) {
      x.phone = 'anonimizado'; x.phoneKey = ''; x.customerId = null; x.fields = {}; x.body = null;
    }
    if (sends.length) await this.sends.save(sends, { chunk: 200 });
    let listRows = 0;
    if (phones.length) {
      const tails = [...new Set(phones.map((p) => p.slice(-8)))];
      const rows: { id: string; phone: string }[] = await this.listRows.query(
        `SELECT l.id, l.phone FROM campaign_list l JOIN campaigns c ON c.id = l."campaignId"
          WHERE c."tenantId" = $1 AND right(l.phone, 8) = ANY($2)`, [user.tenantId, tails]);
      const ids = rows.filter((r) => keys.includes(phoneKey(r.phone) ?? '')).map((r) => r.id);
      if (ids.length) { await this.listRows.delete({ id: In(ids) }); listRows = ids.length; }
    }
    if (customer) await this.customers.delete({ id: customer.id });
    for (const c of convs) void this.messaging.emitConversation(c.id).catch(() => undefined);

    const result = { conversations: convs.length, contacts: contacts.length, files, calls: contactIds.length ? await this.calls.countBy({ contactId: In(contactIds) }) : 0, campaignSends: sends.length + listRows, customer: !!customer };
    // A auditoria guarda só identificadores internos, nunca o nome ou o documento.
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'privacy.anonymize', entity: customer ? 'customer' : 'contact', entityId: customer?.id ?? contactIds[0], ip, meta: result });
    return result;
  }

  /** Apaga o conteúdo de uma conversa (mensagens, anexos, gravações, transcrições, análises) e deixa um aviso. Devolve quantos arquivos apagou. */
  async purgeConversation(conv: Conversation, note: string): Promise<number> {
    const files = await this.medias.findBy({ conversationId: conv.id });
    let n = 0;
    for (const m of files) {
      try { await this.media.remove(m); n++; } catch (err) { this.logger.error(`Não consegui apagar o arquivo ${m.id}: ${(err as Error).message}`); }
    }
    await this.calls.update({ conversationId: conv.id }, { recordingMediaId: null });
    await this.messages.delete({ conversationId: conv.id });
    await this.conversations.update(conv.id, { aiInsights: null, botState: null, csatComment: null, lastMessagePreview: note, purgedAt: new Date() });
    const review = await this.reviews.findOneBy({ conversationId: conv.id });
    if (review) { review.details = { comments: {}, summary: '', strengths: [], improvements: [], alerts: [] }; await this.reviews.save(review); }
    // Aviso no lugar das mensagens (sem mexer na data da última mensagem, que ordena as listas).
    await this.messages.save(this.messages.create({ tenantId: conv.tenantId, conversationId: conv.id, senderType: 'system', type: 'text', body: note, deliveryStatus: 'sent' }));
    return n;
  }

  // ================= Prazos de guarda =================

  private async tick() {
    if (this.busy) return;
    if (!(await this.redis.once(`retencao:${Math.floor(Date.now() / TICK_MS)}`, Math.ceil(TICK_MS / 1000)))) return;
    this.busy = true;
    try {
      const tenants: { id: string }[] = await this.tenants.query(
        `SELECT id FROM tenants WHERE COALESCE((settings->'privacy'->>'conversationDays')::int, 0) > 0
            OR COALESCE((settings->'privacy'->>'recordingDays')::int, 0) > 0 OR COALESCE((settings->'privacy'->>'mediaDays')::int, 0) > 0`);
      for (const t of tenants) {
        try { await this.applyRetention(t.id); } catch (err) { this.logger.error(`Prazo de guarda da empresa ${t.id}: ${(err as Error).message}`); }
      }
    } finally {
      this.busy = false;
    }
  }

  /** O que seria apagado hoje pelos prazos (para a tela mostrar antes de salvar). */
  async pending(tenantId: string, p: PrivacySettings) {
    const now = Date.now();
    const [conv] = p.conversationDays ? await this.conversations.query(
      `SELECT count(*) AS n FROM conversations WHERE "tenantId" = $1 AND status = 'closed' AND "purgedAt" IS NULL AND "closedAt" < $2`,
      [tenantId, new Date(now - p.conversationDays * DAY)]) : [{ n: 0 }];
    const rec = p.recordingDays ? (await this.recordingIds(tenantId, new Date(now - p.recordingDays * DAY), 100_000)).length : 0;
    const [med] = p.mediaDays ? await this.medias.query(
      `${ATTACHMENTS_SQL} SELECT count(*) AS n FROM att`, [tenantId, new Date(now - p.mediaDays * DAY), 1_000_000]) : [{ n: 0 }];
    return { conversations: Number(conv.n), recordings: rec, media: Number(med.n) };
  }

  private async recordingIds(tenantId: string, before: Date, limit: number): Promise<string[]> {
    const rows: { id: string }[] = await this.medias.query(
      `SELECT "recordingMediaId" AS id FROM voice_calls WHERE "tenantId" = $1 AND "recordingMediaId" IS NOT NULL AND "startedAt" < $2
        UNION SELECT "recordingMediaId" FROM voice_internal_calls WHERE "tenantId" = $1 AND "recordingMediaId" IS NOT NULL AND "startedAt" < $2
        LIMIT $3`, [tenantId, before, limit]);
    return rows.map((r) => r.id);
  }

  /** Aplica os prazos de guarda de uma empresa (em lotes; o que sobrar fica para a próxima hora). */
  async applyRetention(tenantId: string) {
    const p = await this.settingsOf(tenantId);
    const now = Date.now();
    const out = { conversations: 0, recordings: 0, media: 0, contacts: 0 };

    if (p.conversationDays > 0) {
      const old = await this.conversations.find({
        where: { tenantId, status: 'closed', purgedAt: IsNull() }, order: { closedAt: 'ASC' }, take: BATCH,
      });
      const cut = new Date(now - p.conversationDays * DAY);
      for (const c of old) {
        if (!c.closedAt || c.closedAt >= cut) break;
        await this.purgeConversation(c, PURGED_RETENTION);
        out.conversations++;
      }
    }

    if (p.recordingDays > 0) {
      const ids = await this.recordingIds(tenantId, new Date(now - p.recordingDays * DAY), BATCH);
      for (const m of ids.length ? await this.medias.findBy({ id: In(ids), tenantId }) : []) {
        await this.dropAttachment(m, 'Gravação apagada pelo prazo de guarda da empresa (LGPD).', true);
        out.recordings++;
      }
      if (ids.length) {
        await this.calls.update({ recordingMediaId: In(ids) }, { recordingMediaId: null });
        await this.internalCalls.update({ recordingMediaId: In(ids) }, { recordingMediaId: null });
      }
    }

    if (p.mediaDays > 0) {
      const rows: { id: string }[] = await this.medias.query(`${ATTACHMENTS_SQL} SELECT id FROM att`, [tenantId, new Date(now - p.mediaDays * DAY), BATCH]);
      for (const m of rows.length ? await this.medias.findBy({ id: In(rows.map((r) => r.id)) }) : []) {
        await this.dropAttachment(m, MEDIA_GONE);
        out.media++;
      }
    }

    if (p.anonymizeContacts && p.conversationDays > 0) {
      // Contatos sem cadastro de cliente, com todas as conversas já apagadas.
      const rows: { id: string }[] = await this.contacts.query(
        `SELECT ct.id FROM contacts ct
          WHERE ct."tenantId" = $1 AND ct."customerId" IS NULL AND ct."externalId" NOT LIKE 'anon-%'
            AND EXISTS (SELECT 1 FROM conversations v WHERE v."contactId" = ct.id)
            AND NOT EXISTS (SELECT 1 FROM conversations v WHERE v."contactId" = ct.id AND v."purgedAt" IS NULL)
          LIMIT $2`, [tenantId, BATCH]);
      for (const r of rows) {
        await this.contacts.update(r.id, { name: ANON_NAME, email: null, phone: null, externalId: `anon-${r.id}` });
        await this.calls.update({ contactId: r.id, direction: 'in' }, { fromNumber: 'anonimizado' });
        await this.calls.update({ contactId: r.id, direction: 'out' }, { toNumber: 'anonimizado' });
        await this.voice.forgetCallbacks(tenantId, [r.id]);
        out.contacts++;
      }
    }

    if (out.conversations || out.recordings || out.media || out.contacts) {
      await this.audit.log({ tenantId, action: 'privacy.retention', meta: out });
      this.logger.log(`Empresa ${tenantId}: ${JSON.stringify(out)}`);
    }
    return out;
  }

  /** Apaga o arquivo e avisa na mensagem que o tinha. */
  private async dropAttachment(m: Media, note: string, recording = false) {
    try { await this.media.remove(m); } catch (err) { this.logger.error(`Não consegui apagar o arquivo ${m.id}: ${(err as Error).message}`); return; }
    const msgs = await this.messages.findBy({ mediaId: m.id });
    for (const msg of msgs) {
      msg.mediaId = null;
      if (recording) {
        // Igual ao prazo de guarda do canal de telefone: a mensagem vira registro da chamada.
        msg.type = 'call';
        msg.body = note;
        msg.meta = { ...(msg.meta ?? {}), recording: false, purged: true };
      } else {
        msg.body = msg.body ? `${msg.body}\n${note}` : note;
      }
    }
    if (msgs.length) await this.messages.save(msgs);
  }
}

/** Anexos (não gravações) de uma empresa enviados antes de $2. Parâmetros: $1 empresa, $2 data, $3 limite. */
const ATTACHMENTS_SQL = `WITH att AS (
  SELECT m.id FROM media m
   WHERE m."tenantId" = $1 AND m."createdAt" < $2
     AND NOT EXISTS (SELECT 1 FROM voice_calls v WHERE v."recordingMediaId" = m.id)
     AND NOT EXISTS (SELECT 1 FROM voice_internal_calls i WHERE i."recordingMediaId" = m.id)
   LIMIT $3)`;
