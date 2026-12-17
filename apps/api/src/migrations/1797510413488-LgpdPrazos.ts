import { MigrationInterface, QueryRunner } from "typeorm";

export class LgpdPrazos1797510413488 implements MigrationInterface {
    name = 'LgpdPrazos1797510413488'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "conversations" ADD "purgedAt" TIMESTAMP WITH TIME ZONE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "purgedAt"`);
    }

}
