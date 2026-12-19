import { MigrationInterface, QueryRunner } from 'typeorm';

export class ChaveApiValidade1797740000000 implements MigrationInterface {
  name = 'ChaveApiValidade1797740000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "api_keys" ADD "expiresAt" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN "expiresAt"`);
  }
}
