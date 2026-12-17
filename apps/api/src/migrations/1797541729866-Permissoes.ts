import { MigrationInterface, QueryRunner } from "typeorm";

export class Permissoes1797541729866 implements MigrationInterface {
    name = 'Permissoes1797541729866'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "users" ADD "permissionsExtra" text array NOT NULL DEFAULT '{}'`);
        await queryRunner.query(`ALTER TABLE "users" ADD "permissionsRevoked" text array NOT NULL DEFAULT '{}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "permissionsRevoked"`);
        await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "permissionsExtra"`);
    }

}
