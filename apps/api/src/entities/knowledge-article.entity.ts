import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * Artigo da base de conhecimento usada pela IA (perguntas frequentes, políticas, preços...).
 * `searchText` guarda título + conteúdo sem acentos e em minúsculas; o Postgres indexa isso
 * com o dicionário português (stemming), então "entregas" encontra "entrega" e "nao" encontra "não".
 */
@Entity('knowledge_articles')
@Index(['tenantId', 'active'])
// Índice GIN da busca: criado na migração Phase3 (synchronize: false para o TypeORM não mexer nele).
@Index('IDX_knowledge_search', { synchronize: false })
export class KnowledgeArticle {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') tenantId: string;
  @Column({ length: 160 }) title: string;
  @Column({ type: 'text' }) content: string;
  @Column({ default: true }) active: boolean;
  @Column({ type: 'text', select: false }) searchText: string;
  @Column({
    type: 'tsvector', select: false, nullable: true,
    generatedType: 'STORED', asExpression: `to_tsvector('portuguese', "searchText")`,
  })
  searchVector: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
