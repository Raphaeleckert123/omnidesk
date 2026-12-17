import { MigrationInterface, QueryRunner } from "typeorm";

export class ClientesEtiquetasCampanhas1797469562544 implements MigrationInterface {
    name = 'ClientesEtiquetasCampanhas1797469562544'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "tags" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(40) NOT NULL, "color" character varying(7) NOT NULL, "scope" character varying(12) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e7dc17249a1148a1970748eda99" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_56c81c9f45acbd7c8d2049b7f8" ON "tags"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_508f50ea5a0b28dfd4a52c0df1" ON "tags"  ("tenantId", "scope", "name") `);
        await queryRunner.query(`CREATE TABLE "customers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(120) NOT NULL, "document" text, "documentHash" character varying(64), "phone" character varying(20), "phoneKey" character varying(20), "tagIds" uuid array NOT NULL DEFAULT '{}', "optOut" boolean NOT NULL DEFAULT false, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_133ec679a801fab5e070f73d3ea" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_37c1a605468d156e6a8f78f1dc" ON "customers"  ("tenantId") `);
        await queryRunner.query(`CREATE INDEX "IDX_5e1d08f0e813efc5b16e4fe07c" ON "customers"  ("tenantId", "phoneKey") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_0eeee86f1e7ae36025f9c5ee6b" ON "customers"  ("tenantId", "documentHash") WHERE "documentHash" IS NOT NULL`);
        await queryRunner.query(`CREATE TABLE "campaigns" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "channelId" uuid NOT NULL, "template" jsonb NOT NULL, "audience" jsonb NOT NULL, "status" character varying(10) NOT NULL, "repeat" character varying(8) NOT NULL DEFAULT 'none', "nextRunAt" TIMESTAMP WITH TIME ZONE, "lastRunAt" TIMESTAMP WITH TIME ZONE, "run" integer NOT NULL DEFAULT '0', "ratePerMinute" integer NOT NULL DEFAULT '60', "replyTagId" uuid, "createdBy" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_831e3fcd4fc45b4e4c3f57a9ee4" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_bc71d0ce99d2d22a485dc27905" ON "campaigns"  ("tenantId") `);
        await queryRunner.query(`CREATE INDEX "IDX_a0531fa1288ba86bfaa2e06d0d" ON "campaigns"  ("status", "nextRunAt") `);
        await queryRunner.query(`CREATE TABLE "campaign_list" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "campaignId" uuid NOT NULL, "phone" character varying(20) NOT NULL, "fields" jsonb NOT NULL, CONSTRAINT "PK_97c610f4f5d4d0f896196a9a343" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_61e8f22bb1115097886c59c96d" ON "campaign_list"  ("campaignId") `);
        await queryRunner.query(`CREATE TABLE "campaign_sends" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "campaignId" uuid NOT NULL, "run" integer NOT NULL, "phone" character varying(20) NOT NULL, "phoneKey" character varying(20) NOT NULL, "customerId" uuid, "fields" jsonb NOT NULL, "status" character varying(10) NOT NULL, "body" text, "error" character varying(200), "wamid" character varying(120), "sentAt" TIMESTAMP WITH TIME ZONE, "repliedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e28ca46eb16c721b58e64a95721" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_f776d0aab47c1741d251a842f6" ON "campaign_sends"  ("wamid") `);
        await queryRunner.query(`CREATE INDEX "IDX_643a2937e7d5d099019784636c" ON "campaign_sends"  ("tenantId", "phoneKey", "sentAt") `);
        await queryRunner.query(`CREATE INDEX "IDX_61f878d7c2e22bdc05dbe6fd94" ON "campaign_sends"  ("campaignId", "run", "status") `);
        await queryRunner.query(`ALTER TABLE "contacts" ADD "customerId" uuid`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "tagIds" uuid array NOT NULL DEFAULT '{}'`);
        await queryRunner.query(`CREATE INDEX "IDX_f418137d00d8b5a598400bbf57" ON "contacts"  ("customerId") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_f418137d00d8b5a598400bbf57"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "tagIds"`);
        await queryRunner.query(`ALTER TABLE "contacts" DROP COLUMN "customerId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_61f878d7c2e22bdc05dbe6fd94"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_643a2937e7d5d099019784636c"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_f776d0aab47c1741d251a842f6"`);
        await queryRunner.query(`DROP TABLE "campaign_sends"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_61e8f22bb1115097886c59c96d"`);
        await queryRunner.query(`DROP TABLE "campaign_list"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_a0531fa1288ba86bfaa2e06d0d"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_bc71d0ce99d2d22a485dc27905"`);
        await queryRunner.query(`DROP TABLE "campaigns"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_0eeee86f1e7ae36025f9c5ee6b"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_5e1d08f0e813efc5b16e4fe07c"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_37c1a605468d156e6a8f78f1dc"`);
        await queryRunner.query(`DROP TABLE "customers"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_508f50ea5a0b28dfd4a52c0df1"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_56c81c9f45acbd7c8d2049b7f8"`);
        await queryRunner.query(`DROP TABLE "tags"`);
    }

}
