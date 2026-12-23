import { MigrationInterface, QueryRunner } from 'typeorm';

/** Backup dos anexos em partes: quais partes cada backup usa. */
export class BackupSoONovo1798020000000 implements MigrationInterface {
  name = 'BackupSoONovo1798020000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "backup_runs" ADD "mediaParts" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "backup_runs" DROP COLUMN "mediaParts"`);
  }
}
