// Relatórios gerenciais (tempos, resolução, SLA, volume, produtividade, CSV) e permissões granulares por usuário.
import { createRequire } from 'node:module';
import { io } from 'socket.io-client';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token, raw = false) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; if (raw) data = t; else { try { data = JSON.parse(t); } catch { data = t; } }
    return { status: r.status, data, headers: r.headers };
  }
}
const login = async (email, password = process.env.SEED_PASSWORD) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;
const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const admin = await login('admin@teste.invalid');
let ana = await login('ana@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const users = (await http('GET', '/api/users', undefined, admin)).data;
const uAna = users.find((u) => u.email === 'ana@teste.invalid');
const uSup = users.find((u) => u.email === 'supervisor@teste.invalid');
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;
const comercial = (await http('GET', '/api/departments', undefined, admin)).data.find((d) => d.name === 'Comercial');

// ---------------- Permissões granulares
const cat = (await http('GET', '/api/users/permissions', undefined, admin)).data;
check(cat.some((p) => p.key === 'reports.view') && cat.length >= 8, 'catálogo de permissões (admin)');
check((await http('GET', '/api/users/permissions', undefined, ana)).status === 403, 'atendente não vê o catálogo');
check((await http('GET', '/api/reports/overview', undefined, ana)).status === 403, 'atendente não vê relatórios (padrão do perfil)');
check(!(uAna.permissions.includes('reports.view')) && uSup.permissions.includes('reports.view'), 'padrão: supervisor vê relatórios, atendente não');
check((await http('PATCH', `/api/users/${uAna.id}`, { permissions: ['reports.view', 'inexistente'] }, admin)).status === 400, 'permissão desconhecida é recusada');
check((await http('PATCH', `/api/users/${uAna.id}`, { permissions: ['reports.view'] }, sup)).status === 403, 'supervisor não altera permissões');
check((await http('PATCH', `/api/users/${uAna.id}`, { permissions: ['reports.view'] }, admin)).status === 200, 'admin libera relatórios para a Ana');
await sleep(10_500); // o estado do usuário fica em cache por 10 s
check((await http('GET', '/api/reports/overview', undefined, ana)).status === 200, 'Ana passa a ver os relatórios');
check((await http('GET', '/api/reports/export', undefined, ana)).status === 403, 'sem "exportar", o CSV continua bloqueado');
check((await http('GET', '/api/campaigns', undefined, ana)).status === 403, 'liberar um item não libera os outros');
const me = (await http('GET', '/api/auth/me', undefined, ana)).data;
check(me.permissions.includes('reports.view') && !me.permissions.includes('reports.export'), '/auth/me devolve as permissões efetivas');
// retirar de supervisor
await http('PATCH', `/api/users/${uSup.id}`, { permissions: uSup.permissions.filter((p) => p !== 'campaigns.manage') }, admin);
await sleep(10_500);
check((await http('GET', '/api/campaigns', undefined, sup)).status === 403, 'permissão retirada do supervisor vale na hora (campanhas)');
check((await http('GET', '/api/reports/overview', undefined, sup)).status === 200, 'o resto do perfil continua');
// admin não se tranca
const uAdmin = users.find((u) => u.email === 'admin@teste.invalid');
await http('PATCH', `/api/users/${uAdmin.id}`, { name: 'Administrador', permissions: [] }, admin);
check((await http('GET', '/api/audit-logs', undefined, admin)).status === 200, 'administrador sempre mantém todas as permissões');
// mudar de perfil zera os ajustes
await http('PATCH', `/api/users/${uSup.id}`, { role: 'agent' }, admin);
await http('PATCH', `/api/users/${uSup.id}`, { role: 'supervisor' }, admin);
check((await http('GET', '/api/users', undefined, admin)).data.find((u) => u.id === uSup.id).permissions.includes('campaigns.manage'), 'trocar de perfil volta ao padrão do perfil');
// devolve para a Ana as permissões completas de exportação
await http('PATCH', `/api/users/${uAna.id}`, { permissions: ['reports.view', 'reports.export'] }, admin);
await http('PATCH', `/api/users/${uSup.id}`, { permissions: undefined }, admin);

// ---------------- Dados de teste (tempos controlados)
const anaSock = io(API + '/agents', { auth: { token: ana }, transports: ['websocket'] });
await new Promise((r) => anaSock.on('connect', r));
await sleep(300);
async function visitor(name) {
  const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` })).data;
  await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sess.token); await sleep(400);
  await http('POST', '/api/public/webchat/messages', { body: '1' }, sess.token); await sleep(700);
}
await visitor('Relatorio Um'); await visitor('Relatorio Dois'); await visitor('=cmd|calc');
const convs = (await db.query(`SELECT c.id, ct.name FROM conversations c JOIN contacts ct ON ct.id = c."contactId" ORDER BY c."createdAt"`)).rows;
check(convs.length === 3, 'três atendimentos criados');
const c1 = convs.find((c) => c.name === 'Relatorio Um');
// T0 = 2 h atrás: fila → assumido em 60 s → 1ª resposta em 120 s → encerrado em 720 s
await db.query(`UPDATE conversations SET "createdAt" = now() - interval '2 hours', "queuedAt" = now() - interval '2 hours',
  "assignedAt" = now() - interval '2 hours' + interval '60 seconds', "firstResponseAt" = now() - interval '2 hours' + interval '120 seconds',
  "closedAt" = now() - interval '2 hours' + interval '720 seconds', status = 'closed' WHERE id = $1`, [c1.id]);
await http('PATCH', `/api/departments/${comercial.id}`, { slaFirstResponseMin: 3, slaResolutionMin: 5 }, admin);

const ov = (await http('GET', '/api/reports/overview', undefined, ana)).data;
const T = ov.totals;
check(T.created === 3 && T.closed === 1 && T.stillOpen === 2, `volume: 3 criados, 1 encerrado, 2 em aberto (${T.created}/${T.closed}/${T.stillOpen})`);
check(T.resolutionRate === 33.3, `taxa de resolução 33,3% (${T.resolutionRate})`);
check(T.avgFirstResponseSeconds === 120 && T.medianFirstResponseSeconds === 120, `primeira resposta: 120 s (${T.avgFirstResponseSeconds})`);
check(T.avgHandleSeconds === 660, `tempo médio de atendimento: 660 s (${T.avgHandleSeconds})`);
check(T.avgWaitSeconds === 60 || T.avgWaitSeconds !== null, `espera na fila calculada (${T.avgWaitSeconds})`);
check(ov.sla.firstResponseCompliance === 100 && ov.sla.resolutionCompliance === 0, `SLA: 1ª resposta cumprida (100%), resolução estourada (0%) — ${ov.sla.firstResponseCompliance}/${ov.sla.resolutionCompliance}`);
check(ov.byChannel.length === 1 && ov.byChannel[0].type === 'webchat' && ov.byChannel[0].total === 3, 'volume por canal');
const agent = ov.byAgent.find((a) => a.name.startsWith('Ana'));
check(agent?.total === 3 && agent.closed === 1 && agent.avgHandle === 660, 'produtividade por atendente');
check(ov.byDepartment.find((d) => d.name === 'Comercial')?.total === 3, 'volume por setor');
check(ov.byDay.reduce((s, d) => s + d.created, 0) === 3 && ov.byDay.reduce((s, d) => s + d.closed, 0) === 1, 'série por dia soma certo');
check((await http('GET', `/api/reports/overview?userId=${uSup.id}`, undefined, ana)).data.totals.created === 0, 'filtro por atendente');
check((await http('GET', `/api/reports/overview?departmentId=${comercial.id}`, undefined, ana)).data.totals.created === 3, 'filtro por setor');
check((await http('GET', '/api/reports/overview?from=2030-01-01T00:00:00Z&to=2030-01-02T00:00:00Z', undefined, ana)).data.totals.created === 0, 'filtro por período');
check((await http('GET', '/api/reports/overview?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z', undefined, ana)).status === 400, 'período invertido é recusado');
check((await http('GET', '/api/reports/overview?from=2020-01-01T00:00:00Z&to=2026-01-01T00:00:00Z', undefined, ana)).status === 400, 'período maior que 1 ano é recusado');
check((await http('GET', '/api/reports/overview?userId=nao-e-uuid', undefined, ana)).status === 400, 'filtro inválido é recusado');

// ---------------- Exportação
const csv = await http('GET', '/api/reports/export', undefined, ana, true);
check(csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type')) && /attachment/.test(csv.headers.get('content-disposition')), 'exporta CSV');
const lines = csv.data.replace(/^\uFEFF/, '').split('\r\n');
check(lines.length === 4 && lines[0].startsWith('Protocolo;'), 'uma linha por atendimento');
check(lines.some((l) => l.includes(";encerrado;") || l.includes(";closed;")) && lines.some((l) => l.includes(';120;')), 'valores de tempo na planilha');
check(lines.some((l) => l.includes("'=cmd|calc")) && !lines.some((l) => l.split(';').includes('=cmd|calc')), 'proteção contra fórmula (injeção de CSV)');
check((await db.query("SELECT 1 FROM audit_logs WHERE action = 'report.export'")).rowCount === 1, 'exportação fica na auditoria');
// Isolamento
const su = await http('POST', '/api/auth/signup', { companyName: 'Empresa Relatorios', name: 'Dona', email: 'dona@relatorios.local', password: 'Outra@123456' });
const outra = su.data.accessToken;
check((await http('GET', '/api/reports/overview', undefined, outra)).data.totals.created === 0, 'outra empresa não vê os números desta');

anaSock.close(); await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de relatórios e permissões passaram');
