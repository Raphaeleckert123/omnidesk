import { MigrationInterface, QueryRunner } from "typeorm";

export class Phase31797027671935 implements MigrationInterface {
    name = 'Phase31797027671935'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "ai_usage" ("tenantId" uuid NOT NULL, "month" character varying(7) NOT NULL, "inputTokens" bigint NOT NULL DEFAULT '0', "outputTokens" bigint NOT NULL DEFAULT '0', "requests" integer NOT NULL DEFAULT '0', CONSTRAINT "PK_f5c23ad3126b7359200c62dfc1f" PRIMARY KEY ("tenantId", "month"))`);
        await queryRunner.query(`INSERT INTO "typeorm_metadata"("database", "schema", "table", "type", "name", "value") VALUES ($1, $2, $3, $4, $5, $6)`, ["omni_mig","public","knowledge_articles","GENERATED_COLUMN","searchVector","to_tsvector('portuguese', \"searchText\")"]);
        await queryRunner.query(`CREATE TABLE "knowledge_articles" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "title" character varying(160) NOT NULL, "content" text NOT NULL, "active" boolean NOT NULL DEFAULT true, "searchText" text NOT NULL, "searchVector" tsvector GENERATED ALWAYS AS (to_tsvector('portuguese', "searchText")) STORED, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_4dff86fc9e08f53fe1d4cfe5fb1" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_c710c250c5768d4911f9a2b397" ON "knowledge_articles"  ("tenantId", "active") `);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "aiInsights" jsonb`);
        await queryRunner.query(`CREATE INDEX "IDX_knowledge_search" ON "knowledge_articles" USING GIN ("searchVector")`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_knowledge_search"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "aiInsights"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_c710c250c5768d4911f9a2b397"`);
        await queryRunner.query(`DROP TABLE "knowledge_articles"`);
        await queryRunner.query(`DELETE FROM "typeorm_metadata" WHERE "type" = $1 AND "name" = $2 AND "database" = $3 AND "schema" = $4 AND "table" = $5`, ["GENERATED_COLUMN","searchVector","omni_mig","public","knowledge_articles"]);
        await queryRunner.query(`DROP TABLE "ai_usage"`);
    }

}
