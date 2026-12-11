import { MigrationInterface, QueryRunner } from "typeorm";

export class Initial1797018597536 implements MigrationInterface {
    name = 'Initial1797018597536'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "audit_logs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid, "userId" uuid, "action" character varying(60) NOT NULL, "entity" character varying(40), "entityId" character varying(64), "meta" jsonb, "ip" character varying(64), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1bb179d048bbc581caa3b013439" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_f09b40d69c2488932373effd4e" ON "audit_logs"  ("tenantId", "createdAt") `);
        await queryRunner.query(`CREATE TABLE "channels" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "type" character varying(20) NOT NULL, "name" character varying(80) NOT NULL, "active" boolean NOT NULL DEFAULT true, "publicKey" character varying(64) NOT NULL, "settings" jsonb NOT NULL DEFAULT '{}', "secrets" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_bc603823f3f741359c2339389f9" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_76d5448719f2b1ecccd8137614" ON "channels"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_8cb4b61af4d6ccb32015242b82" ON "channels"  ("publicKey") `);
        await queryRunner.query(`CREATE TABLE "contacts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "channelType" character varying(20) NOT NULL, "externalId" character varying(120) NOT NULL, "name" character varying(120) NOT NULL, "email" character varying(200), "phone" character varying(30), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b99cd40cfd66a99f1571f4f72e6" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_fd4581e6471df98b5d8d14a634" ON "contacts"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_60d6b02f7fc89506a8c708f641" ON "contacts"  ("tenantId", "channelType", "externalId") `);
        await queryRunner.query(`CREATE TABLE "conversations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "number" SERIAL NOT NULL, "contactId" uuid NOT NULL, "channelId" uuid NOT NULL, "departmentId" uuid, "assignedUserId" uuid, "status" character varying(10) NOT NULL, "queuedAt" TIMESTAMP WITH TIME ZONE, "assignedAt" TIMESTAMP WITH TIME ZONE, "firstResponseAt" TIMESTAMP WITH TIME ZONE, "closedAt" TIMESTAMP WITH TIME ZONE, "lastMessageAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastMessagePreview" character varying(300), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ee34f4f7ced4ec8681f26bf04ef" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_c6b7bd06b2ed2058982f457296" ON "conversations"  ("contactId") `);
        await queryRunner.query(`CREATE INDEX "IDX_b41c19e7b8050e8c54513a3bbc" ON "conversations"  ("tenantId", "assignedUserId", "status") `);
        await queryRunner.query(`CREATE INDEX "IDX_0c72bac95f4646c488d343e120" ON "conversations"  ("tenantId", "departmentId", "status") `);
        await queryRunner.query(`CREATE INDEX "IDX_e795317feb388c94cb17c0f855" ON "conversations"  ("tenantId", "status") `);
        await queryRunner.query(`CREATE TABLE "departments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "description" character varying(300), "distribution" character varying(20) NOT NULL DEFAULT 'least_busy', "position" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_839517a681a86bb84cbcc6a1e9d" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_617394da01e48b2fea5dc80fe2" ON "departments"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "department_members" ("departmentId" uuid NOT NULL, "userId" uuid NOT NULL, "tenantId" uuid NOT NULL, CONSTRAINT "PK_ee5fe8ffdb0036702aa4b3d9154" PRIMARY KEY ("departmentId", "userId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_a8df9864386b587368cc2c747e" ON "department_members"  ("userId") `);
        await queryRunner.query(`CREATE INDEX "IDX_fb7141d48bd184397b1db71220" ON "department_members"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "messages" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "conversationId" uuid NOT NULL, "senderType" character varying(10) NOT NULL, "senderUserId" uuid, "senderName" character varying(120), "body" text NOT NULL, "internal" boolean NOT NULL DEFAULT false, "externalId" character varying(200), "deliveryStatus" character varying(12) NOT NULL DEFAULT 'sent', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_18325f38ae6de43878487eff986" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_809cf06e658568d5579aa335cb" ON "messages"  ("tenantId") `);
        await queryRunner.query(`CREATE INDEX "IDX_1ec186b83e617b0b8afe592a8c" ON "messages"  ("externalId") `);
        await queryRunner.query(`CREATE INDEX "IDX_751332fc6cc6fc576c6975cd07" ON "messages"  ("conversationId", "createdAt") `);
        await queryRunner.query(`CREATE TABLE "quick_replies" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "shortcut" character varying(40) NOT NULL, "body" text NOT NULL, CONSTRAINT "PK_38e5f76733adc50f328c8c0f043" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_e3eb3c0c2d49c1f3d49cd37a7e" ON "quick_replies"  ("tenantId", "shortcut") `);
        await queryRunner.query(`CREATE TABLE "refresh_tokens" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "tokenHash" character varying(64) NOT NULL, "familyId" uuid NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "revokedAt" TIMESTAMP WITH TIME ZONE, "ip" character varying(64), "userAgent" character varying(300), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_7d8bee0204106019488c4c50ffa" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_610102b60fea1455310ccd299d" ON "refresh_tokens"  ("userId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_c25bc63d248ca90e8dcc1d92d0" ON "refresh_tokens"  ("tokenHash") `);
        await queryRunner.query(`CREATE INDEX "IDX_40e9a8b923a1b3fb4429a5c624" ON "refresh_tokens"  ("familyId") `);
        await queryRunner.query(`CREATE TABLE "tenants" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying(120) NOT NULL, "slug" character varying(60) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_2310ecc5cb8be427097154b18fc" UNIQUE ("slug"), CONSTRAINT "PK_53be67a04681c66b87ee27c9321" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE TABLE "users" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(120) NOT NULL, "email" character varying(200) NOT NULL, "passwordHash" character varying NOT NULL, "role" character varying(20) NOT NULL DEFAULT 'agent', "active" boolean NOT NULL DEFAULT true, "totpSecret" text, "totpEnabled" boolean NOT NULL DEFAULT false, "agentStatus" character varying(20) NOT NULL DEFAULT 'paused', "maxConcurrent" integer NOT NULL DEFAULT '5', "lastAssignedAt" TIMESTAMP WITH TIME ZONE, "failedLogins" integer NOT NULL DEFAULT '0', "lockedUntil" TIMESTAMP WITH TIME ZONE, "tokenVersion" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_c58f7e88c286e5e3478960a998" ON "users"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_97672ac88f789774dd47f7c8be" ON "users"  ("email") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_97672ac88f789774dd47f7c8be"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_c58f7e88c286e5e3478960a998"`);
        await queryRunner.query(`DROP TABLE "users"`);
        await queryRunner.query(`DROP TABLE "tenants"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_40e9a8b923a1b3fb4429a5c624"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_c25bc63d248ca90e8dcc1d92d0"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_610102b60fea1455310ccd299d"`);
        await queryRunner.query(`DROP TABLE "refresh_tokens"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_e3eb3c0c2d49c1f3d49cd37a7e"`);
        await queryRunner.query(`DROP TABLE "quick_replies"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_751332fc6cc6fc576c6975cd07"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_1ec186b83e617b0b8afe592a8c"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_809cf06e658568d5579aa335cb"`);
        await queryRunner.query(`DROP TABLE "messages"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_fb7141d48bd184397b1db71220"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_a8df9864386b587368cc2c747e"`);
        await queryRunner.query(`DROP TABLE "department_members"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_617394da01e48b2fea5dc80fe2"`);
        await queryRunner.query(`DROP TABLE "departments"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_e795317feb388c94cb17c0f855"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_0c72bac95f4646c488d343e120"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_b41c19e7b8050e8c54513a3bbc"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_c6b7bd06b2ed2058982f457296"`);
        await queryRunner.query(`DROP TABLE "conversations"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_60d6b02f7fc89506a8c708f641"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_fd4581e6471df98b5d8d14a634"`);
        await queryRunner.query(`DROP TABLE "contacts"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_8cb4b61af4d6ccb32015242b82"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_76d5448719f2b1ecccd8137614"`);
        await queryRunner.query(`DROP TABLE "channels"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_f09b40d69c2488932373effd4e"`);
        await queryRunner.query(`DROP TABLE "audit_logs"`);
    }

}
