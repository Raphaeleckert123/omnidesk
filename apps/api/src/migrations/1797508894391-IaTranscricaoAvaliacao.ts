import { MigrationInterface, QueryRunner } from "typeorm";

export class IaTranscricaoAvaliacao1797508894391 implements MigrationInterface {
    name = 'IaTranscricaoAvaliacao1797508894391'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "conversation_reviews" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "conversationId" uuid NOT NULL, "agentUserId" uuid NOT NULL, "score" smallint NOT NULL, "scores" jsonb NOT NULL, "details" text NOT NULL, "timing" jsonb, "model" character varying(120) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_adf8ed58746c015af023292d546" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_ee295137f3df046bcb64ae3c63" ON "conversation_reviews"  ("conversationId") `);
        await queryRunner.query(`CREATE INDEX "IDX_6f7e0c4860b7ac6b69eae2e949" ON "conversation_reviews"  ("tenantId", "agentUserId", "createdAt") `);
        await queryRunner.query(`ALTER TABLE "ai_usage" ADD "transcriptions" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "ai_usage" ADD "audioSeconds" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "media" ADD "transcript" text`);
        await queryRunner.query(`ALTER TABLE "media" ADD "transcriptStatus" character varying(10)`);
        await queryRunner.query(`ALTER TABLE "media" ADD "transcriptError" character varying(200)`);
        await queryRunner.query(`ALTER TABLE "media" ADD "transcriptAt" TIMESTAMP WITH TIME ZONE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "media" DROP COLUMN "transcriptAt"`);
        await queryRunner.query(`ALTER TABLE "media" DROP COLUMN "transcriptError"`);
        await queryRunner.query(`ALTER TABLE "media" DROP COLUMN "transcriptStatus"`);
        await queryRunner.query(`ALTER TABLE "media" DROP COLUMN "transcript"`);
        await queryRunner.query(`ALTER TABLE "ai_usage" DROP COLUMN "audioSeconds"`);
        await queryRunner.query(`ALTER TABLE "ai_usage" DROP COLUMN "transcriptions"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_6f7e0c4860b7ac6b69eae2e949"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ee295137f3df046bcb64ae3c63"`);
        await queryRunner.query(`DROP TABLE "conversation_reviews"`);
    }

}
