import { MigrationInterface, QueryRunner } from "typeorm";

export class WhatsappChamadas1797611647314 implements MigrationInterface {
    name = 'WhatsappChamadas1797611647314'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "whatsapp_calls" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "channelId" uuid NOT NULL, "conversationId" uuid NOT NULL, "contactId" uuid NOT NULL, "callId" character varying(200) NOT NULL, "fromNumber" character varying(40) NOT NULL, "status" character varying(10) NOT NULL, "agentUserId" uuid, "offerSdp" text, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "answeredAt" TIMESTAMP WITH TIME ZONE, "endedAt" TIMESTAMP WITH TIME ZONE, "talkSeconds" integer, "endReason" character varying(60), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_539d0e6b2212d160ada8ec505a6" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_f99f91b16377e301ce44c1a1ad" ON "whatsapp_calls"  ("conversationId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_934436c7294220b80f88cee630" ON "whatsapp_calls"  ("callId") `);
        await queryRunner.query(`CREATE INDEX "IDX_eb65a943c6ffc4cfb2fd6ef290" ON "whatsapp_calls"  ("tenantId", "status") `);
        await queryRunner.query(`CREATE INDEX "IDX_b83e870675f3fff0a1a48b26b9" ON "whatsapp_calls"  ("tenantId", "startedAt") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_b83e870675f3fff0a1a48b26b9"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_eb65a943c6ffc4cfb2fd6ef290"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_934436c7294220b80f88cee630"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_f99f91b16377e301ce44c1a1ad"`);
        await queryRunner.query(`DROP TABLE "whatsapp_calls"`);
    }

}
