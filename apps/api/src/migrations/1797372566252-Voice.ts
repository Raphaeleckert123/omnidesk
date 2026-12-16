import { MigrationInterface, QueryRunner } from "typeorm";

export class Voice1797372566252 implements MigrationInterface {
    name = 'Voice1797372566252'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "voice_calls" ("id" uuid NOT NULL, "tenantId" uuid NOT NULL, "channelId" uuid NOT NULL, "conversationId" uuid NOT NULL, "contactId" uuid NOT NULL, "direction" character varying(3) NOT NULL, "fromNumber" character varying(40) NOT NULL, "toNumber" character varying(40) NOT NULL, "departmentId" uuid, "agentUserId" uuid, "status" character varying(14) NOT NULL, "priority" smallint NOT NULL DEFAULT '0', "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "queuedAt" TIMESTAMP WITH TIME ZONE, "answeredAt" TIMESTAMP WITH TIME ZONE, "endedAt" TIMESTAMP WITH TIME ZONE, "waitSeconds" integer, "talkSeconds" integer, "transfers" smallint NOT NULL DEFAULT '0', "missedOffers" smallint NOT NULL DEFAULT '0', "recordingMediaId" uuid, "hangupCause" character varying(60), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_72ab91ece82712a00fa92140908" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_306d35e4a73f00b9000efb2b29" ON "voice_calls"  ("conversationId") `);
        await queryRunner.query(`CREATE INDEX "IDX_ed64dd6994ed8db7692e8b6b1f" ON "voice_calls"  ("agentUserId") `);
        await queryRunner.query(`CREATE INDEX "IDX_be55813f621414244153d45200" ON "voice_calls"  ("tenantId", "status") `);
        await queryRunner.query(`CREATE INDEX "IDX_7fe35e97486bbce1d615542388" ON "voice_calls"  ("tenantId", "startedAt") `);
        await queryRunner.query(`ALTER TABLE "department_members" ADD "voiceSkill" smallint NOT NULL DEFAULT '5'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "department_members" DROP COLUMN "voiceSkill"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_7fe35e97486bbce1d615542388"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_be55813f621414244153d45200"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_ed64dd6994ed8db7692e8b6b1f"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_306d35e4a73f00b9000efb2b29"`);
        await queryRunner.query(`DROP TABLE "voice_calls"`);
    }

}
