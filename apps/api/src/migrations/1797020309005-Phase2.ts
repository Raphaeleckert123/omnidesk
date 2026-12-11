import { MigrationInterface, QueryRunner } from "typeorm";

export class Phase21797020309005 implements MigrationInterface {
    name = 'Phase21797020309005'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "flows" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "draft" jsonb NOT NULL, "published" jsonb, "publishedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c346955f4318ef565e6928462fe" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_59249e02936e5e32f9ee3e5a7f" ON "flows"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "media" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "conversationId" uuid NOT NULL, "fileName" character varying(200) NOT NULL, "mimeType" character varying(100) NOT NULL, "size" integer NOT NULL, "storageKey" character varying(300) NOT NULL, "sha256" character varying(64) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_f4e0fcac36e050de337b670d8bd" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_0890b6f7e95be519162fdcd8c8" ON "media"  ("tenantId") `);
        await queryRunner.query(`CREATE INDEX "IDX_0f6fe2740cabd919691f2d761e" ON "media"  ("conversationId") `);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "lastInboundAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "botState" jsonb`);
        await queryRunner.query(`ALTER TABLE "messages" ADD "type" character varying(10) NOT NULL DEFAULT 'text'`);
        await queryRunner.query(`ALTER TABLE "messages" ADD "mediaId" uuid`);
        await queryRunner.query(`ALTER TABLE "messages" ADD "meta" jsonb`);
        await queryRunner.query(`ALTER TABLE "tenants" ADD "settings" jsonb NOT NULL DEFAULT '{}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "tenants" DROP COLUMN "settings"`);
        await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "meta"`);
        await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "mediaId"`);
        await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "type"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "botState"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "lastInboundAt"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_0f6fe2740cabd919691f2d761e"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_0890b6f7e95be519162fdcd8c8"`);
        await queryRunner.query(`DROP TABLE "media"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_59249e02936e5e32f9ee3e5a7f"`);
        await queryRunner.query(`DROP TABLE "flows"`);
    }

}
