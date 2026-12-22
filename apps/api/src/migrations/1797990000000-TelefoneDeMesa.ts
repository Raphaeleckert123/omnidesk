import { MigrationInterface, QueryRunner } from 'typeorm';

export class TelefoneDeMesa1797990000000 implements MigrationInterface {
    name = 'TelefoneDeMesa1797990000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "users" ADD "voiceDevice" character varying(8) NOT NULL DEFAULT 'web'`);
        await queryRunner.query(`ALTER TABLE "users" ADD "deskKey" character varying(48)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "deskKey"`);
        await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "voiceDevice"`);
    }
}
