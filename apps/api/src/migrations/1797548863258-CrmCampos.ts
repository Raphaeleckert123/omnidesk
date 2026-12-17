import { MigrationInterface, QueryRunner } from "typeorm";

export class CrmCampos1797548863258 implements MigrationInterface {
    name = 'CrmCampos1797548863258'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "custom_field_defs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "key" character varying(40) NOT NULL, "label" character varying(60) NOT NULL, "type" character varying(10) NOT NULL, "options" text array NOT NULL DEFAULT '{}', "position" integer NOT NULL DEFAULT '0', CONSTRAINT "PK_198c28e25e49af33042262975a2" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_2d557999a264b21166b7e2cb21" ON "custom_field_defs"  ("tenantId", "key") `);
        await queryRunner.query(`ALTER TABLE "customers" ADD "customFields" jsonb NOT NULL DEFAULT '{}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "customers" DROP COLUMN "customFields"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_2d557999a264b21166b7e2cb21"`);
        await queryRunner.query(`DROP TABLE "custom_field_defs"`);
    }

}
