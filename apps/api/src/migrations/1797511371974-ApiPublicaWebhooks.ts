import { MigrationInterface, QueryRunner } from "typeorm";

export class ApiPublicaWebhooks1797511371974 implements MigrationInterface {
    name = 'ApiPublicaWebhooks1797511371974'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "api_keys" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "prefix" character varying(16) NOT NULL, "keyHash" character varying(64) NOT NULL, "scopes" text array NOT NULL DEFAULT '{}', "allowedIps" text array NOT NULL DEFAULT '{}', "createdBy" uuid NOT NULL, "lastUsedAt" TIMESTAMP WITH TIME ZONE, "revokedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_5c8a79801b44bd27b79228e1dad" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_2cd545077d6e6e8378b051cf1b" ON "api_keys"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_df3b25181df0b4b59bd93f16e1" ON "api_keys"  ("keyHash") `);
        await queryRunner.query(`CREATE TABLE "webhooks" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "url" character varying(500) NOT NULL, "events" text array NOT NULL DEFAULT '{}', "secret" text NOT NULL, "active" boolean NOT NULL DEFAULT true, "failures" integer NOT NULL DEFAULT '0', "lastStatus" integer, "lastError" character varying(200), "lastDeliveryAt" TIMESTAMP WITH TIME ZONE, "createdBy" uuid NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9e8795cfc899ab7bdaa831e8527" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_0421912cfbf202d08d43c99839" ON "webhooks"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "webhook_deliveries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "webhookId" uuid NOT NULL, "event" character varying(40) NOT NULL, "payload" jsonb NOT NULL, "status" character varying(10) NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "nextAttemptAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastStatus" integer, "lastError" character varying(200), "durationMs" integer, "deliveredAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_535dd409947fb6d8fc6dfc0112a" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_ab7a4dca7a25e29b745e2e1b60" ON "webhook_deliveries"  ("webhookId") `);
        await queryRunner.query(`CREATE INDEX "IDX_2ea65145f74113a92ac3107d54" ON "webhook_deliveries"  ("status", "nextAttemptAt") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_2ea65145f74113a92ac3107d54"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ab7a4dca7a25e29b745e2e1b60"`);
        await queryRunner.query(`DROP TABLE "webhook_deliveries"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_0421912cfbf202d08d43c99839"`);
        await queryRunner.query(`DROP TABLE "webhooks"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_df3b25181df0b4b59bd93f16e1"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_2cd545077d6e6e8378b051cf1b"`);
        await queryRunner.query(`DROP TABLE "api_keys"`);
    }

}
