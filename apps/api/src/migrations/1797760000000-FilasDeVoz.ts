import { MigrationInterface, QueryRunner } from "typeorm";

export class FilasDeVoz1797760000000 implements MigrationInterface {
    name = 'FilasDeVoz1797760000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "voice_queues" ("id" uuid NOT NULL, "tenantId" uuid NOT NULL, "departmentId" uuid NOT NULL, "name" character varying(80), "strategy" character varying(14) NOT NULL DEFAULT 'skill', "membership" character varying(10) NOT NULL DEFAULT 'department', "ringSeconds" smallint, "wrapUpSeconds" smallint, "maxWaitSeconds" integer, "maxWaiting" smallint, "tierDelaySeconds" integer NOT NULL DEFAULT '0', "agingSeconds" integer NOT NULL DEFAULT '0', "stickySeconds" integer NOT NULL DEFAULT '0', "announceSeconds" integer NOT NULL DEFAULT '0', "callback" boolean NOT NULL DEFAULT false, "survey" boolean NOT NULL DEFAULT false, "slaSeconds" smallint, "slaTarget" smallint NOT NULL DEFAULT '80', "alertWaitSeconds" integer, "hours" jsonb, "overflow" jsonb NOT NULL DEFAULT '{}', "prompts" jsonb NOT NULL DEFAULT '{}', "position" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_8c84a65c92d4dc8885d09f79bff" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_29fddcb90258de0a3568ecb2b8" ON "voice_queues"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "voice_queue_members" ("queueId" uuid NOT NULL, "userId" uuid NOT NULL, "tenantId" uuid NOT NULL, "level" smallint NOT NULL DEFAULT '1', "skill" smallint NOT NULL DEFAULT '5', "hours" jsonb, CONSTRAINT "PK_4c8955702b5dbbfeaa32b9dd116" PRIMARY KEY ("queueId", "userId"))`);
        await queryRunner.query(`CREATE INDEX "IDX_c82e2de5bb7071b088e7ad2b38" ON "voice_queue_members"  ("userId") `);
        await queryRunner.query(`CREATE INDEX "IDX_d208d1dbd9eba2b084d68e4f20" ON "voice_queue_members"  ("tenantId") `);
        await queryRunner.query(`CREATE TABLE "voice_callbacks" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "channelId" uuid NOT NULL, "queueId" uuid NOT NULL, "contactId" uuid NOT NULL, "originCallId" uuid NOT NULL, "number" character varying(40) NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'pending', "priority" smallint NOT NULL DEFAULT '0', "attempts" smallint NOT NULL DEFAULT '0', "requestedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "notBefore" TIMESTAMP WITH TIME ZONE, "doneAt" TIMESTAMP WITH TIME ZONE, "agentUserId" uuid, "callId" uuid, "result" character varying(60), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_eb0f40b0828ca53fc87be7162a3" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_1c5f83b468d972a83768d986a7" ON "voice_callbacks"  ("tenantId", "status") `);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "queueId" uuid`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "overflows" smallint NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "voice_calls" ADD "callbackId" uuid`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "callbackId"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "overflows"`);
        await queryRunner.query(`ALTER TABLE "voice_calls" DROP COLUMN "queueId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_1c5f83b468d972a83768d986a7"`);
        await queryRunner.query(`DROP TABLE "voice_callbacks"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_d208d1dbd9eba2b084d68e4f20"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_c82e2de5bb7071b088e7ad2b38"`);
        await queryRunner.query(`DROP TABLE "voice_queue_members"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_29fddcb90258de0a3568ecb2b8"`);
        await queryRunner.query(`DROP TABLE "voice_queues"`);
    }

}
