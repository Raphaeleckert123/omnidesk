import { MigrationInterface, QueryRunner } from 'typeorm';
import { isSealed, openJson, sealText } from '../common/crypto.js';

/**
 * Cifra os fluxos (chatbot/URA) que já existiam: os blocos HTTP podem ter cabeçalhos com chaves de acesso (Authorization),
 * que ficavam em texto puro no banco e nos backups. Pode ser executada de novo sem problema (o que já está cifrado é pulado).
 */
export class CifrarFluxos1797710000000 implements MigrationInterface {
  name = 'CifrarFluxos1797710000000';
  private static readonly BATCH = 200;

  private async each(q: QueryRunner, pending: string, map: (r: { id: string; draft: unknown; published: unknown }) => [string | null, string | null]) {
    for (;;) {
      const rows: { id: string; draft: unknown; published: unknown }[] = await q.query(`SELECT id, draft, published FROM flows WHERE ${pending} LIMIT ${CifrarFluxos1797710000000.BATCH}`);
      if (!rows.length) return;
      for (const r of rows) {
        const [draft, published] = map(r);
        await q.query(`UPDATE flows SET draft = $2::jsonb, published = $3::jsonb WHERE id = $1`, [r.id, draft, published]);
      }
    }
  }

  public async up(q: QueryRunner): Promise<void> {
    const seal = (v: unknown) => (v == null ? null : JSON.stringify(isSealed(v) ? v : sealText(JSON.stringify(v))));
    await this.each(q, `jsonb_typeof(draft) <> 'string' OR (published IS NOT NULL AND jsonb_typeof(published) <> 'string')`, (r) => [seal(r.draft), seal(r.published)]);
  }

  public async down(q: QueryRunner): Promise<void> {
    const open = (v: unknown) => (v == null ? null : JSON.stringify(openJson(v)));
    await this.each(q, `jsonb_typeof(draft) = 'string' OR (published IS NOT NULL AND jsonb_typeof(published) = 'string')`, (r) => [open(r.draft), open(r.published)]);
  }
}
