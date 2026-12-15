import { MigrationInterface, QueryRunner } from 'typeorm';

/** Acesso remoto pela VPN (PANEL_REMOTE_NETWORKS): liberado por usuário, desligado por padrão. */
export class AcessoRemoto1798000000000 implements MigrationInterface {
  name = 'AcessoRemoto1798000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "remoteAccess" boolean NOT NULL DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "remoteAccess"`);
  }
}
