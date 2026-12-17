import { MigrationInterface, QueryRunner } from "typeorm";

export class PesquisaSatisfacao1797507100937 implements MigrationInterface {
    name = 'PesquisaSatisfacao1797507100937'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "conversations" ADD "csatScore" smallint`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "csatComment" text`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "csatStep" character varying(10)`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "csatAskedAt" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "conversations" ADD "csatAnsweredAt" TIMESTAMP WITH TIME ZONE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "csatAnsweredAt"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "csatAskedAt"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "csatStep"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "csatComment"`);
        await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "csatScore"`);
    }

}
