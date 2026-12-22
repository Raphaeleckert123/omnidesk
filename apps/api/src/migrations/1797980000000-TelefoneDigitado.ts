import { MigrationInterface, QueryRunner } from 'typeorm';

export class TelefoneDigitado1797980000000 implements MigrationInterface {
    name = 'TelefoneDigitado1797980000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "contacts" ADD "phoneTyped" boolean NOT NULL DEFAULT false`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "contacts" DROP COLUMN "phoneTyped"`);
    }
}
