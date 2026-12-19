import { MigrationInterface, QueryRunner } from "typeorm";

export class Automacao1797700000000 implements MigrationInterface {
    name = 'Automacao1797700000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "automation_rules" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "name" character varying(80) NOT NULL, "enabled" boolean NOT NULL DEFAULT true, "trigger" character varying(20) NOT NULL, "conditions" jsonb NOT NULL DEFAULT '{}', "actions" jsonb NOT NULL DEFAULT '[]', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_automation_rules_id" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_automation_rules_tenant" ON "automation_rules" ("tenantId")`);
        await queryRunner.query(`CREATE TABLE "automation_runs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "ruleId" uuid NOT NULL, "ruleName" character varying(80) NOT NULL, "conversationId" uuid NOT NULL, "trigger" character varying(20) NOT NULL, "status" character varying(10) NOT NULL, "attempts" integer NOT NULL DEFAULT 1, "progress" integer NOT NULL DEFAULT 0, "error" character varying(300), "nextAttemptAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_automation_runs_id" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_automation_runs_tenant_created" ON "automation_runs" ("tenantId", "createdAt")`);
        await queryRunner.query(`CREATE INDEX "IDX_automation_runs_status_next" ON "automation_runs" ("status", "nextAttemptAt")`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE "automation_runs"`);
        await queryRunner.query(`DROP TABLE "automation_rules"`);
    }

}
