import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MigrationInterface, QueryRunner } from 'typeorm';
import { isSealed, openFile, openJson, openText, sealFile, sealText } from '../common/crypto.js';

const BATCH = 500;
const mediaRoot = () => resolve(process.env.MEDIA_DIR ?? join(process.cwd(), 'storage'));

/**
 * Criptografa o conteúdo que já existia: mensagens, prévias, análises da IA, estado do robô,
 * nomes de anexos e os próprios arquivos de anexo no disco. Pode ser executada de novo sem problema
 * (o que já está cifrado é pulado).
 */
export class EncryptContent1797040000000 implements MigrationInterface {
  name = 'EncryptContent1797040000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "conversations" ALTER COLUMN "lastMessagePreview" TYPE text`);
    await q.query(`ALTER TABLE "media" ALTER COLUMN "fileName" TYPE text`);

    await this.eachRow(q, 'messages', ['body'], (r) => ({ body: sealText(r.body) }), `"body" NOT LIKE 'enc1:%'`);
    await this.eachRow(q, 'media', ['fileName'], (r) => ({ fileName: sealText(r.fileName) }), `"fileName" NOT LIKE 'enc1:%'`);
    await this.eachRow(
      q,
      'conversations',
      ['lastMessagePreview', 'aiInsights', 'botState'],
      (r) => ({
        lastMessagePreview: r.lastMessagePreview == null || isSealed(r.lastMessagePreview) ? r.lastMessagePreview : sealText(r.lastMessagePreview),
        aiInsights: sealJsonb(r.aiInsights),
        botState: sealJsonb(r.botState),
      }),
      `("lastMessagePreview" IS NOT NULL AND "lastMessagePreview" NOT LIKE 'enc1:%')
         OR ("aiInsights" IS NOT NULL AND jsonb_typeof("aiInsights") <> 'string')
         OR ("botState" IS NOT NULL AND jsonb_typeof("botState") <> 'string')`,
    );

    // Arquivos de anexo já gravados no disco.
    const files: { storageKey: string }[] = await q.query(`SELECT "storageKey" FROM "media"`);
    for (const f of files) {
      const path = join(mediaRoot(), f.storageKey);
      try {
        const buf = await readFile(path);
        if (openFile(buf) === buf) await writeFile(path, sealFile(buf), { mode: 0o600 });
      } catch {
        // arquivo ausente: ignora
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await this.eachRow(q, 'messages', ['body'], (r) => ({ body: openText(r.body) }), `"body" LIKE 'enc1:%'`);
    await this.eachRow(q, 'media', ['fileName'], (r) => ({ fileName: openText(r.fileName) }), `"fileName" LIKE 'enc1:%'`);
    await this.eachRow(
      q,
      'conversations',
      ['lastMessagePreview', 'aiInsights', 'botState'],
      (r) => ({
        lastMessagePreview: r.lastMessagePreview == null ? null : openText(r.lastMessagePreview),
        aiInsights: r.aiInsights == null ? null : JSON.stringify(openJson(r.aiInsights)),
        botState: r.botState == null ? null : JSON.stringify(openJson(r.botState)),
      }),
      `"lastMessagePreview" LIKE 'enc1:%' OR jsonb_typeof("aiInsights") = 'string' OR jsonb_typeof("botState") = 'string'`,
    );
    const files: { storageKey: string }[] = await q.query(`SELECT "storageKey" FROM "media"`);
    for (const f of files) {
      const path = join(mediaRoot(), f.storageKey);
      try {
        await writeFile(path, openFile(await readFile(path)), { mode: 0o600 });
      } catch {
        // arquivo ausente: ignora
      }
    }
    await q.query(`ALTER TABLE "media" ALTER COLUMN "fileName" TYPE varchar(200)`);
    await q.query(`ALTER TABLE "conversations" ALTER COLUMN "lastMessagePreview" TYPE varchar(300)`);
  }

  /** Atualiza em lotes as linhas que ainda não estão no formato desejado. */
  private async eachRow(q: QueryRunner, table: string, cols: string[], map: (r: any) => Record<string, unknown>, pending: string) {
    const list = cols.map((c) => `"${c}"`).join(', ');
    let rows: any[] = await q.query(`SELECT "id", ${list} FROM "${table}" WHERE ${pending} LIMIT ${BATCH}`);
    while (rows.length > 0) {
      for (const r of rows) {
        const v = map(r);
        const sets = cols.map((c, i) => `"${c}" = $${i + 2}`).join(', ');
        await q.query(`UPDATE "${table}" SET ${sets} WHERE "id" = $1`, [r.id, ...cols.map((c) => v[c])]);
      }
      rows = await q.query(`SELECT "id", ${list} FROM "${table}" WHERE ${pending} LIMIT ${BATCH}`);
    }
  }
}

/** Valor jsonb (objeto) → texto cifrado guardado como string jsonb. */
function sealJsonb(v: unknown): string | null {
  if (v == null) return null;
  if (isSealed(v)) return JSON.stringify(v);
  return JSON.stringify(sealText(JSON.stringify(v)));
}
