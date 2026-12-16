import { MigrationInterface, QueryRunner } from 'typeorm';

/** Ligações entre ramais (gravadas e arquivadas como as demais). */
export class InternalCalls1797400000000 implements MigrationInterface {
  name = 'InternalCalls1797400000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "voice_internal_calls" ("id" uuid NOT NULL, "tenantId" uuid NOT NULL, "fromUserId" uuid NOT NULL, "toUserId" uuid NOT NULL, "fromExt" character varying(10) NOT NULL, "toExt" character varying(10) NOT NULL, "status" character varying(12) NOT NULL, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "answeredAt" TIMESTAMP WITH TIME ZONE, "endedAt" TIMESTAMP WITH TIME ZONE, "talkSeconds" integer, "recordingMediaId" uuid, "hangupCause" character varying(60), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_voice_internal_calls" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "IDX_vic_from" ON "voice_internal_calls" ("fromUserId")`);
    await q.query(`CREATE INDEX "IDX_vic_to" ON "voice_internal_calls" ("toUserId")`);
    await q.query(`CREATE INDEX "IDX_vic_tenant_started" ON "voice_internal_calls" ("tenantId", "startedAt")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "voice_internal_calls"`);
  }
}
