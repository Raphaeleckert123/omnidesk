import { MigrationInterface, QueryRunner } from "typeorm";

export class AtendimentoSla1797539115334 implements MigrationInterface {
    name = 'AtendimentoSla1797539115334'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "conversation_events" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "conversationId" uuid NOT NULL, "type" character varying(16) NOT NULL, "userId" uuid, "userName" character varying(120), "detail" jsonb, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), CONSTRAINT "PK_d69d1aeac5bf8d33983a582653d" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_b338d7b4e42262fa92e43127c5" ON "conversation_events"  ("tenantId") `);
        await queryRunner.query(`CREATE INDEX "IDX_d7ff530880dbcf82f10926dfb3" ON "conversation_events"  ("conversationId", "createdAt") `);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "priority" smallint NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "reopenCount" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "stalledAlertedAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "slaAlertedAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "departments" ADD "slaFirstResponseMin" integer`);
        await queryRunner.query(`ALTER TABLE "departments" ADD "slaResolutionMin" integer`);
        await queryRunner.query(`ALTER TABLE "departments" ADD "stalledMin" integer`);
        await queryRunner.query(`ALTER TABLE "backup_settings" ALTER COLUMN "destination" SET DEFAULT '{"type":"none"}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "backup_settings" ALTER COLUMN "destination" SET DEFAULT '{"type": "none"}'`);
        await queryRunner.query(`ALTER TABLE "departments" DROP COLUMN "stalledMin"`);
        await queryRunner.query(`ALTER TABLE "departments" DROP COLUMN "slaResolutionMin"`);
        await queryRunner.query(`ALTER TABLE "departments" DROP COLUMN "slaFirstResponseMin"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "slaAlertedAt"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "stalledAlertedAt"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "reopenCount"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "priority"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_d7ff530880dbcf82f10926dfb3"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_b338d7b4e42262fa92e43127c5"`);
        await queryRunner.query(`DROP TABLE "conversation_events"`);
    }

}
