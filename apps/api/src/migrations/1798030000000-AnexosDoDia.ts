import { MigrationInterface, QueryRunner } from 'typeorm';

/** Achar os anexos novos sem varrer a tabela: eles vão para a nuvem assim que chegam. */
export class AnexosDoDia1798030000000 implements MigrationInterface {
  name = 'AnexosDoDia1798030000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX "IDX_c58bf8951c9a6ba9277eebcbf5" ON "media" ("createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_c58bf8951c9a6ba9277eebcbf5"`);
  }
}
