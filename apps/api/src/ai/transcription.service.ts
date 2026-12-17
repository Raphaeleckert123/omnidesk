import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { Conversation, Media, Message, Tenant } from '../entities/index.js';
import type { TranscriptionSettings } from '../entities/tenant.entity.js';
import { MediaService } from '../media/media.service.js';
import { aiSettingsOf, PROVIDERS } from './ai-config.js';
import { AiService } from './ai.service.js';
import { AiError } from './providers.js';
import { transcribeAudio, transcriptionOf, TRANSCRIPTION_PROVIDERS } from './transcription.js';

const month = () => new Date().toISOString().slice(0, 7);
const CONCURRENCY = Math.max(1, Number(process.env.TRANSCRIBE_CONCURRENCY) || 2);

/** Fila de transcrição: mensagens de voz e gravações de ligações viram texto (cifrado) no próprio anexo. */
@Injectable()
export class TranscriptionService implements OnModuleInit {
  private readonly logger = new Logger(TranscriptionService.name);
  private running = 0;
  private readonly queue: string[] = [];

  constructor(
    private readonly media: MediaService,
    private readonly messaging: MessagingService,
    private readonly ai: AiService,
    @InjectRepository(Media) private readonly medias: Repository<Media>,
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
  ) {}

  /** Transcrições que estavam em andamento quando o servidor parou ficam liberadas para tentar de novo. */
  async onModuleInit() {
    await this.medias.query(
      `UPDATE media SET "transcriptStatus" = 'failed', "transcriptError" = 'Interrompida (o servidor reiniciou). Tente de novo.'
        WHERE "transcriptStatus" = 'pending' AND "transcriptAt" < now() - interval '15 minutes'`,
    ).catch(() => undefined);
  }

  async settingsOf(tenantId: string): Promise<TranscriptionSettings> {
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    return transcriptionOf(t.settings?.transcription);
  }

  /** Chave própria; sem ela, reaproveita a da IA quando é o mesmo provedor (ex.: OpenAI ou Groq). */
  async keyOf(tenantId: string, s: TranscriptionSettings): Promise<string | null> {
    if (s.apiKeyEnc) return decrypt(s.apiKeyEnc);
    const t = await this.tenants.findOneByOrFail({ id: tenantId });
    const ai = aiSettingsOf(t.settings?.ai);
    if (ai.apiKeyEnc && ai.provider === s.provider && PROVIDERS[ai.provider]) return decrypt(ai.apiKeyEnc);
    return null;
  }

  configured(s: TranscriptionSettings, hasKey: boolean) {
    const p = TRANSCRIPTION_PROVIDERS[s.provider];
    if (!p || !s.model) return false;
    if (!p.baseUrl && !s.baseUrl) return false;
    return !p.needsKey || hasKey;
  }

  async monthUsage(tenantId: string) {
    const [u] = await this.medias.query(`SELECT transcriptions, "audioSeconds" FROM ai_usage WHERE "tenantId" = $1 AND month = $2`, [tenantId, month()]);
    return { month: month(), transcriptions: Number(u?.transcriptions ?? 0), audioMinutes: Math.round(Number(u?.audioSeconds ?? 0) / 60) };
  }

  /**
   * Põe o anexo na fila. `auto` = chamado sozinho (mensagem de voz ou gravação): só transcreve se a opção estiver ligada.
   * Devolve false se não entrou na fila (desligado, não é áudio ou já transcrito).
   */
  async enqueue(mediaId: string, auto: 'audio' | 'call' | null = null): Promise<boolean> {
    const m = await this.medias.findOneBy({ id: mediaId });
    if (!m || this.media.typeOf(m.mimeType) !== 'audio') return false;
    const s = await this.settingsOf(m.tenantId);
    if (!s.enabled) return false;
    if (auto === 'audio' && !s.autoAudio) return false;
    if (auto === 'call' && !s.autoCalls) return false;
    // Só uma transcrição por anexo (pendente há muito tempo pode tentar de novo).
    const [, affected] = await this.medias.query(
      `UPDATE media SET "transcriptStatus" = 'pending', "transcriptError" = NULL, "transcriptAt" = now()
        WHERE id = $1 AND ("transcriptStatus" IS NULL OR "transcriptStatus" = 'failed'
          OR ("transcriptStatus" = 'pending' AND "transcriptAt" < now() - interval '15 minutes'))`,
      [mediaId],
    );
    if (!affected) return false;
    await this.notify(mediaId);
    this.queue.push(mediaId);
    this.pump();
    return true;
  }

  private pump() {
    while (this.running < CONCURRENCY && this.queue.length) {
      const id = this.queue.shift()!;
      this.running++;
      void this.process(id).finally(() => { this.running--; this.pump(); });
    }
  }

  private async process(mediaId: string) {
    const m = await this.medias.findOneBy({ id: mediaId });
    if (!m) return;
    try {
      const s = await this.settingsOf(m.tenantId);
      const key = await this.keyOf(m.tenantId, s);
      if (!s.enabled || !this.configured(s, !!key)) throw new AiError('not_configured', 'Configure a transcrição em Inteligência artificial');
      if (s.monthlyMinutes > 0 && (await this.monthUsage(m.tenantId)).audioMinutes >= s.monthlyMinutes) {
        throw new AiError('budget', 'Limite mensal de minutos de transcrição atingido');
      }
      const file = await this.media.read(m);
      const out = await transcribeAudio(
        { provider: s.provider, model: s.model, baseUrl: s.baseUrl, apiKey: key, language: s.language },
        file, m.mimeType, m.fileName,
      );
      // Duração: exata no WAV; nos outros formatos, estimada pelo tamanho (voz compactada ~ 2 KB/s).
      const seconds = out.seconds ?? Math.max(1, Math.round(file.length / 2000));
      await this.medias.update(m.id, { transcript: out.text.slice(0, 100_000), transcriptStatus: 'done', transcriptError: null, transcriptAt: new Date() });
      await this.medias.query(
        `INSERT INTO ai_usage ("tenantId", month, transcriptions, "audioSeconds") VALUES ($1, $2, 1, $3)
         ON CONFLICT ("tenantId", month) DO UPDATE SET transcriptions = ai_usage.transcriptions + 1, "audioSeconds" = ai_usage."audioSeconds" + EXCLUDED."audioSeconds"`,
        [m.tenantId, month(), seconds],
      );
      const recording = await this.notify(m.id);
      // Ligação: com o texto da conversa, o resumo e a avaliação do atendente podem ser feitos.
      if (recording) this.ai.analyzeInBackground(recording, 'summary');
    } catch (err) {
      const msg = err instanceof AiError ? err.message : 'Falha ao transcrever';
      if (!(err instanceof AiError)) this.logger.warn(`Transcrição do anexo ${m.id} falhou: ${(err as Error).message}`);
      await this.medias.update(m.id, { transcriptStatus: 'failed', transcriptError: msg.slice(0, 200), transcriptAt: new Date() });
      await this.notify(m.id);
    }
  }

  /** Atualiza a mensagem no painel. Devolve o id da conversa se o anexo é a gravação de uma ligação. */
  private async notify(mediaId: string): Promise<string | null> {
    const msgs = await this.medias.manager.find(Message, { where: { mediaId } });
    let recording: string | null = null;
    for (const msg of msgs) {
      const conv = await this.medias.manager.findOneBy(Conversation, { id: msg.conversationId });
      if (!conv) continue;
      await this.messaging.emitMessageUpdate(conv, msg);
      if (msg.meta?.recording) recording = conv.id;
    }
    return recording;
  }
}
