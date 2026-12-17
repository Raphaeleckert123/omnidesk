import { MigrationInterface, QueryRunner } from "typeorm";

export class BackupNuvem1797518036012 implements MigrationInterface {
    name = 'BackupNuvem1797518036012'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "backup_settings" ("id" smallint NOT NULL DEFAULT '1', "ageRecipient" character varying(100), "includeMedia" boolean NOT NULL DEFAULT true, "includeLogs" boolean NOT NULL DEFAULT false, "hour" smallint NOT NULL DEFAULT '3', "keepDays" smallint NOT NULL DEFAULT '14', "destination" jsonb NOT NULL DEFAULT '{"type":"none"}', "destinationSecret" text, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_bae1cf1091b1f856098097f9510" PRIMARY KEY ("id"))`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "uploadStatus" character varying(12)`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "uploadAttempts" smallint NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "uploadNextAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "uploadError" text`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "uploadedAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "backup_runs" ADD "remote" character varying(400)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "remote"`);
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "uploadedAt"`);
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "uploadError"`);
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "uploadNextAt"`);
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "uploadAttempts"`);
        await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "uploadStatus"`);
        await queryRunner.query(`DROP TABLE "backup_settings"`);
    }

}
