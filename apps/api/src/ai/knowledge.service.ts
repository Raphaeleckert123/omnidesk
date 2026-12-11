import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { KnowledgeArticle } from '../entities/index.js';
import { normalizeSearch } from './ai-config.js';

export interface KnowledgeHit { id: string; title: string; content: string; rank: number }

/** Base de conhecimento por empresa, com busca de texto em português no próprio Postgres. */
@Injectable()
export class KnowledgeService {
  constructor(@InjectRepository(KnowledgeArticle) private readonly repo: Repository<KnowledgeArticle>) {}

  list(tenantId: string) {
    return this.repo.find({ where: { tenantId }, order: { title: 'ASC' } });
  }

  async get(tenantId: string, id: string) {
    const a = await this.repo.findOneBy({ id, tenantId });
    if (!a) throw new NotFoundException('Artigo não encontrado');
    return a;
  }

  async save(tenantId: string, data: { title: string; content: string; active?: boolean }, id?: string) {
    const searchText = normalizeSearch(`${data.title}\n${data.content}`);
    if (id) {
      await this.get(tenantId, id);
      await this.repo.update({ id, tenantId }, { ...data, searchText });
      return this.get(tenantId, id);
    }
    const saved = await this.repo.save(this.repo.create({ tenantId, ...data, active: data.active ?? true, searchText }));
    return this.get(tenantId, saved.id);
  }

  async remove(tenantId: string, id: string) {
    await this.get(tenantId, id);
    await this.repo.delete({ id, tenantId });
  }

  /** Artigos ativos mais relevantes para o texto (qualquer palavra conta; o Postgres ordena pela relevância). */
  async search(tenantId: string, text: string, limit = 4): Promise<KnowledgeHit[]> {
    const words = [...new Set(normalizeSearch(text).match(/[a-z0-9]{3,}/g) ?? [])].slice(0, 40);
    if (!words.length) return [];
    const rows: { id: string; title: string; content: string; rank: string }[] = await this.repo.query(
      `SELECT a.id, a.title, a.content, ts_rank(a."searchVector", q) AS rank
         FROM knowledge_articles a, to_tsquery('portuguese', $2) q
        WHERE a."tenantId" = $1 AND a.active AND a."searchVector" @@ q
        ORDER BY rank DESC, a."updatedAt" DESC
        LIMIT $3`,
      [tenantId, words.join(' | '), limit],
    );
    return rows.map((r) => ({ ...r, rank: Number(r.rank) }));
  }
}
