import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { UnansweredQuestion } from '../entities/index.js';
import { normalizeSearch } from './ai-config.js';
import { KnowledgeService } from './knowledge.service.js';

const HUMAN_ASK = /humano|atendente|pessoa|alguem|falar com/;
const GREETING_WORDS = new Set(['oi', 'ola', 'bom', 'boa', 'dia', 'tarde', 'noite', 'tudo', 'bem', 'e', 'ai', 'td', 'blz', 'beleza', 'obrigado', 'obrigada', 'ok', 'valeu', 'tchau', 'ate', 'logo']);

/** Perguntas que a IA não soube responder: viram uma lista para a equipe transformar em artigos da base. */
@Injectable()
export class UnansweredService {
  private readonly logger = new Logger(UnansweredService.name);

  constructor(
    @InjectRepository(UnansweredQuestion) private readonly repo: Repository<UnansweredQuestion>,
    private readonly knowledge: KnowledgeService,
  ) {}

  /** Vale registrar? Pergunta de verdade (não saudação nem pedido de atendente) sem artigo na base. */
  static worth(text: string, handoff: boolean): boolean {
    const n = normalizeSearch(text).trim();
    const words = n.match(/[a-z0-9]+/g) ?? [];
    if (n.length < 10 || words.every((w) => GREETING_WORDS.has(w.replace(/(.)\1+$/, '$1'))) || HUMAN_ASK.test(n)) return false;
    return handoff || n.includes('?');
  }

  /** Nunca atrapalha o atendimento: erro aqui só vai para o log. */
  async record(tenantId: string, conversationId: string, question: string) {
    try {
      const clean = question.replace(/\s+/g, ' ').trim().slice(0, 500);
      const key = createHash('sha1').update(normalizeSearch(clean).replace(/[^a-z0-9 ]/g, '').trim().slice(0, 200)).digest('hex');
      const res = await this.repo.query(
        `UPDATE unanswered_questions SET count = count + 1, "lastAskedAt" = now(), "lastConversationId" = $3,
           status = CASE WHEN status = 'answered' THEN status ELSE 'open' END
         WHERE "tenantId" = $1 AND key = $2 RETURNING id`, [tenantId, key, conversationId]);
      if ((Array.isArray(res[0]) ? res[0] : res).length) return;
      await this.repo.save(this.repo.create({ tenantId, key, question: clean, lastConversationId: conversationId }));
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') this.logger.warn(`Pergunta sem resposta não registrada: ${(err as Error).message}`);
    }
  }

  async list(tenantId: string, status: 'open' | 'answered' | 'ignored' = 'open') {
    const rows = await this.repo.find({ where: { tenantId, status }, order: status === 'open' ? { count: 'DESC', lastAskedAt: 'DESC' } : { resolvedAt: 'DESC' }, take: 200 });
    return rows;
  }

  async openCount(tenantId: string) { return this.repo.countBy({ tenantId, status: 'open' }); }

  private async get(tenantId: string, id: string) {
    const q = await this.repo.findOneBy({ id, tenantId });
    if (!q) throw new NotFoundException('Pergunta não encontrada');
    return q;
  }

  /** A equipe escreve a resposta: vira artigo da base (a IA passa a usar) e a pergunta sai da lista. */
  async answer(tenantId: string, userId: string, id: string, data: { title?: string; content: string }) {
    const q = await this.get(tenantId, id);
    if (q.status === 'answered') throw new BadRequestException('Esta pergunta já foi respondida');
    const title = (data.title?.trim() || q.question).slice(0, 160);
    const article = await this.knowledge.save(tenantId, { title, content: data.content.trim(), active: true });
    await this.repo.update({ id, tenantId }, { status: 'answered', articleId: article.id, resolvedBy: userId, resolvedAt: new Date() });
    return { question: await this.get(tenantId, id), article };
  }

  async ignore(tenantId: string, userId: string, id: string) {
    await this.get(tenantId, id);
    await this.repo.update({ id, tenantId }, { status: 'ignored', resolvedBy: userId, resolvedAt: new Date() });
    return this.get(tenantId, id);
  }

  async reopen(tenantId: string, id: string) {
    const q = await this.get(tenantId, id);
    if (q.status === 'answered') throw new BadRequestException('Pergunta já respondida: edite o artigo da base');
    await this.repo.update({ id, tenantId }, { status: 'open', resolvedBy: null, resolvedAt: null });
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string) {
    await this.get(tenantId, id);
    await this.repo.delete({ id, tenantId });
  }
}
