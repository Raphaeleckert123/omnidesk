// Enche o banco com o histórico de uma operação que já roda há tempo: contatos, atendimentos, mensagens cifradas e ligações.
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { chownSync, mkdirSync, writeFileSync } from 'node:fs';
import { sealText } from '../../dist/common/crypto.js';

const CONV = Number(process.env.ATENDIMENTOS ?? 200_000), CONTATOS = Math.round(CONV / 4), MIDIA_MB = Number(process.env.MIDIA_MB ?? 500);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const t0 = Date.now();
const t = (await db.query(`SELECT id FROM tenants LIMIT 1`)).rows[0].id;
const canal = (await db.query(`SELECT id FROM channels WHERE "tenantId" = $1 AND type = 'webchat' LIMIT 1`, [t])).rows[0].id;
const frases = ['Bom dia, quero negociar minha dívida', 'O valor atualizado é R$ 1.284,90, com 12% de desconto à vista', 'Pode parcelar em 6 vezes?', 'Fechado, acordo registrado', 'Não recebi o boleto ainda', 'Envio o boleto agora por aqui',
  'Já paguei na semana passada', 'Vou verificar o pagamento e retorno', 'Prefiro falar por telefone', 'Obrigado pelo atendimento'].map((f) => sealText(f + '. ' + 'Detalhe do atendimento anterior deste cliente. '.repeat(2)));
await db.query('SET synchronous_commit = off');
await db.query('SET maintenance_work_mem = \'512MB\'');
await db.query(`INSERT INTO contacts (id, "tenantId", "channelType", "externalId", name, phone) SELECT md5('ct' || g)::uuid, $1, 'whatsapp', '5511' || (900000000 + g), 'Cliente ' || g, '5511' || (900000000 + g) FROM generate_series(1, $2::int) g`, [t, CONTATOS]);
await db.query(`INSERT INTO conversations (id, "tenantId", "contactId", "channelId", "departmentId", "assignedUserId", status, "lastMessageAt", "createdAt", "closedAt", "assignedAt", "firstResponseAt", "lastMessagePreview")
  SELECT md5('cv' || g)::uuid, $1, md5('ct' || (1 + g % $2::int))::uuid, $3, d.id, u.id, 'closed', x.at + interval '20 minutes', x.at, x.at + interval '20 minutes', x.at + interval '1 minute', x.at + interval '2 minutes', $5
  FROM generate_series(1, $4::int) g CROSS JOIN LATERAL (SELECT now() - interval '1 day' - (g::float8 / $4 * 365) * interval '1 day' AS at) x
  CROSS JOIN LATERAL (SELECT (SELECT array_agg(id ORDER BY id) FROM departments WHERE "tenantId" = $1) AS ds, (SELECT array_agg(id ORDER BY id) FROM users WHERE "tenantId" = $1 AND role = 'agent') AS us) a
  CROSS JOIN LATERAL (SELECT a.ds[1 + g % array_length(a.ds, 1)] AS id) d CROSS JOIN LATERAL (SELECT a.us[1 + g % array_length(a.us, 1)] AS id) u`, [t, CONTATOS, canal, CONV, frases[3]]);
console.log(`  ${CONTATOS} contatos e ${CONV} atendimentos (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
await db.query(`INSERT INTO messages ("tenantId", "conversationId", "senderType", type, body, "createdAt")
  SELECT $1, md5('cv' || g)::uuid, CASE WHEN k % 2 = 0 THEN 'contact' ELSE 'agent' END, 'text', ($2::text[])[1 + (g + k) % 10], now() - interval '1 day' - (g::float8 / $3 * 365) * interval '1 day' + k * interval '2 minutes'
  FROM generate_series(1, $3::int) g, generate_series(0, 7) k`, [t, frases, CONV]);
console.log(`  ${CONV * 8} mensagens cifradas (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
await db.query('ANALYZE');
mkdirSync('/media/carga', { recursive: true });
chownSync('/media', 1000, 1000); // a API grava as gravações aqui e não roda como root
for (let i = 0; i < MIDIA_MB; i++) writeFileSync(`/media/carga/${i}.bin`, randomBytes(1 << 20));
const tam = (await db.query(`SELECT pg_size_pretty(pg_database_size(current_database())) s`)).rows[0].s;
console.log(`  banco: ${tam}; gravações e anexos: ${MIDIA_MB} MB; preparado em ${((Date.now() - t0) / 1000).toFixed(0)} s`);
await db.end();
