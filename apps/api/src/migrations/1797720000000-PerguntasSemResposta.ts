import { MigrationInterface, QueryRunner } from 'typeorm';

export class PerguntasSemResposta1797720000000 implements MigrationInterface {
  name = 'PerguntasSemResposta1797720000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "unanswered_questions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "key" character varying(40) NOT NULL, "question" text NOT NULL, "count" integer NOT NULL DEFAULT 1, "status" character varying(10) NOT NULL DEFAULT 'open', "lastConversationId" uuid, "articleId" uuid, "resolvedBy" uuid, "resolvedAt" TIMESTAMP WITH TIME ZONE, "firstAskedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "lastAskedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_unanswered_questions_id" PRIMARY KEY ("id"))`);
    await q.query(`CREATE UNIQUE INDEX "UQ_unanswered_tenant_key" ON "unanswered_questions" ("tenantId", "key")`);
    await q.query(`CREATE INDEX "IDX_unanswered_tenant_status" ON "unanswered_questions" ("tenantId", "status", "lastAskedAt")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "unanswered_questions"`);
  }
}
