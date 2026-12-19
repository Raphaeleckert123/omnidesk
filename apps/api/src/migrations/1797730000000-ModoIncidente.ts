import { MigrationInterface, QueryRunner } from 'typeorm';

export class ModoIncidente1797730000000 implements MigrationInterface {
  name = 'ModoIncidente1797730000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "incidents" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "tenantId" uuid NOT NULL, "title" character varying(120) NOT NULL, "message" text NOT NULL, "expectedAt" TIMESTAMP WITH TIME ZONE, "status" character varying(10) NOT NULL DEFAULT 'active', "source" character varying(10) NOT NULL DEFAULT 'manual', "resolutionMessage" text, "startedBy" uuid, "resolvedBy" uuid, "calmSince" TIMESTAMP WITH TIME ZONE, "notified" integer NOT NULL DEFAULT 0, "notifyFailed" integer NOT NULL DEFAULT 0, "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "resolvedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_incidents_id" PRIMARY KEY ("id"))`);
    await q.query(`CREATE INDEX "IDX_incidents_tenant_status" ON "incidents" ("tenantId", "status")`);
    await q.query(`CREATE TABLE "incident_subscribers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "incidentId" uuid NOT NULL, "contactId" uuid NOT NULL, "channelId" uuid NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_incident_subscribers_id" PRIMARY KEY ("id"))`);
    await q.query(`CREATE UNIQUE INDEX "UQ_incident_subscriber" ON "incident_subscribers" ("incidentId", "contactId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "incident_subscribers"`);
    await q.query(`DROP TABLE "incidents"`);
  }
}
