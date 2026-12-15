import { MigrationInterface, QueryRunner } from 'typeorm';

/** Histórico de backups do servidor (pedidos pelo painel e agendados). */
export class Backups1797371922313 implements MigrationInterface {
  name = 'Backups1797371922313';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "backup_runs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "status" character varying(20) NOT NULL, "trigger" character varying(20) NOT NULL, "requestedBy" uuid, "label" character varying(40), "encrypted" boolean, "keysIncluded" boolean, "appVersion" character varying(80), "components" jsonb, "error" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "startedAt" TIMESTAMP WITH TIME ZONE, "finishedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_fae0096e47c04baf8723aa492e1" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_98c23b9b43e9f1441b530f988f" ON "backup_runs" ("createdAt") `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_98c23b9b43e9f1441b530f988f"`);
    await queryRunner.query(`DROP TABLE "backup_runs"`);
  }
}
