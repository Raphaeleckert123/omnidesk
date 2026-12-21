import { MigrationInterface, QueryRunner } from "typeorm";

export class Metricas1797893683075 implements MigrationInterface {
    name = 'Metricas1797893683075'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "voice_queue_entries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "callId" uuid NOT NULL, "queueId" uuid NOT NULL, "enteredAt" TIMESTAMP WITH TIME ZONE NOT NULL, "leftAt" TIMESTAMP WITH TIME ZONE, "outcome" character varying(10), "waitSeconds" integer, "agentUserId" uuid, CONSTRAINT "PK_95fefed922f3ebf6472acd249bf" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_74a121edeb93a140d35d4434ef" ON "voice_queue_entries"  ("callId") `);
        await queryRunner.query(`CREATE INDEX "IDX_28a422f24162399cf2208d0289" ON "voice_queue_entries"  ("tenantId", "enteredAt") `);
        await queryRunner.query(`CREATE TABLE "voice_agent_events" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "userId" uuid NOT NULL, "status" character varying(10) NOT NULL, "reason" character varying(60) NOT NULL DEFAULT '', "at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_f6c60a10c663b6707ce48b9c56d" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_771f5712f2e374d74beba6ef10" ON "voice_agent_events"  ("tenantId", "at") `);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "causeCode" smallint`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "holdSeconds" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "rating" smallint`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "rtt" real`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "jitter" real`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "loss" real`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "mos" real`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "mos"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "loss"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "jitter"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "rtt"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "rating"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "holdSeconds"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "causeCode"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_771f5712f2e374d74beba6ef10"`);
        await queryRunner.query(`DROP TABLE "voice_agent_events"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_28a422f24162399cf2208d0289"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_74a121edeb93a140d35d4434ef"`);
        await queryRunner.query(`DROP TABLE "voice_queue_entries"`);
    }

}
