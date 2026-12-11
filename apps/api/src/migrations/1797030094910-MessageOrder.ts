import { MigrationInterface, QueryRunner } from "typeorm";

export class MessageOrder1797030094910 implements MigrationInterface {
    name = 'MessageOrder1797030094910'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_751332fc6cc6fc576c6975cd07"`);
        await queryRunner.query(`ALTER TABLE "messages" ALTER COLUMN "createdAt" SET DEFAULT clock_timestamp()`);
        await queryRunner.query(`CREATE INDEX "IDX_751332fc6cc6fc576c6975cd07" ON "messages"  ("conversationId", "createdAt") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_751332fc6cc6fc576c6975cd07"`);
        await queryRunner.query(`ALTER TABLE "messages" ALTER COLUMN "createdAt" SET DEFAULT now()`);
        await queryRunner.query(`CREATE INDEX "IDX_751332fc6cc6fc576c6975cd07" ON "messages" USING btree ("conversationId", "createdAt") `);
    }

}
