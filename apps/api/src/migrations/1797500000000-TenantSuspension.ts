import { MigrationInterface, QueryRunner } from 'typeorm';

/** Suspensão de empresas clientes pelo administrador da plataforma. */
export class TenantSuspension1797500000000 implements MigrationInterface {
  name = 'TenantSuspension1797500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tenants" ADD "suspendedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "tenants" ADD "suspendReason" character varying(300)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tenants" DROP COLUMN "suspendReason"`);
    await queryRunner.query(`ALTER TABLE "tenants" DROP COLUMN "suspendedAt"`);
  }
}
