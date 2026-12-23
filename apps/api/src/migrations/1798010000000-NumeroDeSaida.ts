import { MigrationInterface, QueryRunner } from 'typeorm';

/** Número de saída por ramal e o endereço de rede de onde o telefone de mesa registra. */
export class NumeroDeSaida1798010000000 implements MigrationInterface {
  name = 'NumeroDeSaida1798010000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD "outboundChannelId" uuid`);
    await queryRunner.query(`ALTER TABLE "users" ADD "outboundNumber" character varying(20)`);
    await queryRunner.query(`ALTER TABLE "users" ADD "deskIp" character varying(45)`);
    await queryRunner.query(`ALTER TABLE "users" ADD "deskKnownIp" character varying(45)`);
    await queryRunner.query(`ALTER TABLE "users" ADD "deskSeenAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "users" ADD "deskLocked" boolean NOT NULL DEFAULT false`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const c of ['deskLocked', 'deskSeenAt', 'deskKnownIp', 'deskIp', 'outboundNumber', 'outboundChannelId']) {
      await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "${c}"`);
    }
  }
}
