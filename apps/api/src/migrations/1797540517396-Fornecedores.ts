import { MigrationInterface, QueryRunner } from "typeorm";

export class Fornecedores1797540517396 implements MigrationInterface {
    name = 'Fornecedores1797540517396'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "suppliers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(120) NOT NULL, "tradeName" character varying(120), "document" text, "documentHash" character varying(64), "phone" character varying(20), "email" character varying(160), "contactName" character varying(120), "category" character varying(60), "address" character varying(300), "notes" text, "active" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b70ac51766a9e3144f778cfe81e" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_dd5cd678c4e94ddb93a224e711" ON "suppliers"  ("tenantId") `);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_cc8de03731501e768aa35240db" ON "suppliers"  ("tenantId", "documentHash") WHERE "documentHash" IS NOT NULL`);
        await queryRunner.query(`ALTER TABLE "backup_settings" ALTER COLUMN "destination" SET DEFAULT '{"type":"none"}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "backup_settings" ALTER COLUMN "destination" SET DEFAULT '{"type": "none"}'`);
        await queryRunner.query(`DROP INDEX "public"."IDX_cc8de03731501e768aa35240db"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_dd5cd678c4e94ddb93a224e711"`);
        await queryRunner.query(`DROP TABLE "suppliers"`);
    }

}
