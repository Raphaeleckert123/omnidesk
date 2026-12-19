// Automação por eventos: regras (SLA estourado, parado, encerrado, reaberto), condições, ações, histórico, repetição em falha e isolamento.
// A API precisa rodar com SLA_TICK_MS=500 e AUTOMATION_TICK_MS=300. Roda depois do seed.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (r.status === 429 && i < 4) { await sleep((Number(r.headers.get('retry-after')) || 15) * 1000 + 250); continue; }
    const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
    return { status: r.status, data };
  }
}
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(250); } };
const login = async (email, password = process.env.SEED_PASSWORD) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;
const depts = (await http('GET', '/api/departments', undefined, admin)).data;
const comercial = depts.find((d) => d.name === 'Comercial');
const outroSetor = depts.find((d) => d.id !== comercial.id);
await http('PATCH', `/api/departments/${comercial.id}`, { slaFirstResponseMin: 5, slaResolutionMin: 60, stalledMin: 30 }, admin);
const su = await http('POST', '/api/auth/signup', { companyName: 'Outra Empresa Auto', name: 'Dona', email: 'dona@automacao.local', password: 'Outra@123456' });
const outra = su.data.accessToken ?? (await login('dona@automacao.local', 'Outra@123456'));

// ---- Permissões e validação
check((await http('GET', '/api/automations')).status === 401, 'rota exige login');
check((await http('GET', '/api/automations', undefined, ana)).status === 403, 'atendente não gerencia automações');
const base = { name: 'Escalar SLA', trigger: 'sla_breached', conditions: { departmentId: comercial.id }, actions: [{ type: 'set_priority', priority: 2 }, { type: 'note', text: 'SLA estourado ({{protocolo}})' }, { type: 'notify', text: 'Cliente {{nome}} esperando' }] };
check((await http('POST', '/api/automations', { ...base, name: '' }, sup)).status === 400, 'nome obrigatório');
check((await http('POST', '/api/automations', { ...base, trigger: 'qualquer' }, sup)).status === 400, 'evento inválido recusado');
check((await http('POST', '/api/automations', { ...base, actions: [] }, sup)).status === 400, 'precisa de ao menos uma ação');
check((await http('POST', '/api/automations', { ...base, actions: [{ type: 'apagar_tudo' }] }, sup)).status === 400, 'ação desconhecida recusada');
check((await http('POST', '/api/automations', { ...base, actions: [{ type: 'set_priority', priority: 9 }] }, sup)).status === 400, 'prioridade inválida recusada');
check((await http('POST', '/api/automations', { ...base, actions: [{ type: 'note', text: '  ' }] }, sup)).status === 400, 'texto vazio recusado');
check((await http('POST', '/api/automations', { ...base, conditions: { departmentId: '11111111-1111-4111-8111-111111111111' } }, sup)).status === 400, 'setor inexistente recusado');
const outraDept = (await http('GET', '/api/departments', undefined, outra)).data[0];
if (outraDept) check((await http('POST', '/api/automations', { ...base, conditions: { departmentId: outraDept.id } }, sup)).status === 400, 'setor de outra empresa recusado');

const ruleA = (await http('POST', '/api/automations', base, sup)).data;
check(!!ruleA.id && ruleA.enabled === true, 'supervisor cria a regra');
const ruleClose = (await http('POST', '/api/automations', { name: 'Agradecer', trigger: 'closed', actions: [{ type: 'send_message', text: 'Obrigado, {{nome}}! Protocolo {{protocolo}}.' }] }, sup)).data;
const ruleOff = (await http('POST', '/api/automations', { name: 'Desligada', trigger: 'sla_breached', enabled: false, actions: [{ type: 'note', text: 'NAO-DEVE-RODAR' }] }, sup)).data;
const ruleOther = (await http('POST', '/api/automations', { name: 'Outro setor', trigger: 'sla_breached', conditions: { departmentId: outroSetor.id }, actions: [{ type: 'note', text: 'SETOR-ERRADO' }] }, sup)).data;
check((await http('GET', '/api/automations', undefined, outra)).data.length === 0, 'outra empresa não vê as regras');
check((await http('PATCH', `/api/automations/${ruleA.id}`, { enabled: false }, outra)).status === 404, 'outra empresa não altera a regra');
check((await http('DELETE', `/api/automations/${ruleA.id}`, undefined, outra)).status === 404, 'outra empresa não apaga a regra');

// ---- Escalonamento por SLA
async function visitor(name, dept = '1') {
  const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` })).data;
  await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sess.token);
  await sleep(400);
  await http('POST', '/api/public/webchat/messages', { body: dept }, sess.token);
  await sleep(700);
  return sess.token;
}
const tk = await visitor('Cliente Auto');
const conv = (await db.query('SELECT id, priority FROM conversations ORDER BY "createdAt" DESC LIMIT 1')).rows[0];
check(!!conv && conv.priority === 0, 'atendimento novo em prioridade normal');
await db.query('UPDATE conversations SET "createdAt" = now() - interval \'10 minutes\' WHERE id = $1', [conv.id]);
const urgent = await until(async () => (await db.query('SELECT 1 FROM conversations WHERE id = $1 AND priority = 2', [conv.id])).rows[0]);
check(!!urgent, 'SLA estourado: a automação subiu a prioridade para urgente');
// O evento é gravado logo depois da mudança de prioridade: espera ele aparecer em vez de supor que já está lá.
const ev = await until(async () => { const l = (await http('GET', `/api/conversations/${conv.id}/events`, undefined, sup)).data; return Array.isArray(l) && l.some((e) => e.type === 'priority') ? l : null; }) ?? [];
check(ev.some((e) => e.type === 'priority' && e.userName === 'Automação'), 'histórico mostra que foi a Automação');
const runs = await until(async () => { const r = (await http('GET', '/api/automations/runs', undefined, sup)).data; return r.find((x) => x.ruleId === ruleA.id && x.status === 'ok'); });
check(!!runs && runs.progress === 3 && runs.attempts === 1 && runs.conversationId === conv.id, 'histórico registra a execução (3 ações, 1 tentativa)');
const all = (await http('GET', '/api/automations/runs', undefined, sup)).data;
check(!all.some((x) => x.ruleId === ruleOff.id || x.ruleId === ruleOther.id), 'regra desligada e regra de outro setor não rodaram');
check((await http('GET', '/api/automations/runs', undefined, outra)).data.length === 0, 'outra empresa não vê o histórico');
await sleep(1500);
check((await http('GET', '/api/automations/runs', undefined, sup)).data.filter((x) => x.ruleId === ruleA.id).length === 1, 'a regra roda uma vez por evento');
const history = (await http('GET', `/api/public/webchat/messages`, undefined, tk)).data;
check(!JSON.stringify(history).includes('SLA estourado'), 'a nota interna não aparece para o cliente');

// ---- Encerrar: mensagem automática ao cliente com variáveis
await http('POST', `/api/conversations/${conv.id}/close`, {}, sup);
const thanks = await until(async () => JSON.stringify((await http('GET', '/api/public/webchat/messages', undefined, tk)).data).match(/Obrigado, [^!]+! Protocolo \d{14}\./));
check(!!thanks && !/\{\{/.test(thanks[0]), 'ao encerrar, o cliente recebe a mensagem com nome e protocolo preenchidos');

// ---- Falha permanente (ação inválida em tempo de execução) não é repetida
await db.query(`UPDATE automation_rules SET actions = $2::jsonb, trigger = 'reopened', enabled = true WHERE id = $1`, [ruleOther.id, JSON.stringify([{ type: 'transfer', departmentId: '22222222-2222-4222-8222-222222222222' }])]);
await db.query(`UPDATE automation_rules SET conditions = '{}'::jsonb WHERE id = $1`, [ruleOther.id]);
await http('POST', `/api/conversations/${conv.id}/reopen`, {}, sup);
const failed = await until(async () => (await http('GET', '/api/automations/runs?status=failed', undefined, sup)).data.find((x) => x.ruleId === ruleOther.id));
check(!!failed && failed.attempts === 1 && /Setor/.test(failed.error ?? ''), 'erro de regra de negócio vira "falhou" na hora, sem repetir');

// ---- Repetição: execução pendente vencida é retomada e conclui
const rid = (await db.query(`INSERT INTO automation_runs ("tenantId", "ruleId", "ruleName", "conversationId", trigger, status, attempts, progress, error, "nextAttemptAt")
  SELECT "tenantId", id, name, $2, 'closed', 'retrying', 1, 0, 'falha temporária', now() - interval '1 minute' FROM automation_rules WHERE id = $1 RETURNING id`, [ruleClose.id, conv.id])).rows[0].id;
const retried = await until(async () => { const r = (await db.query('SELECT status, attempts, progress FROM automation_runs WHERE id = $1', [rid])).rows[0]; return r.status === 'ok' ? r : null; });
check(!!retried && retried.attempts === 2 && retried.progress === 1, 'execução com falha temporária é repetida e conclui (2ª tentativa)');

// ---- Edição e remoção
const upd = await http('PATCH', `/api/automations/${ruleA.id}`, { enabled: false, name: 'Escalar SLA (pausada)' }, sup);
check(upd.status === 200 && upd.data.enabled === false && upd.data.name === 'Escalar SLA (pausada)', 'supervisor pausa e renomeia a regra');
check((await http('DELETE', `/api/automations/${ruleA.id}`, undefined, sup)).status === 204, 'supervisor apaga a regra');
check((await http('GET', '/api/automations', undefined, sup)).data.every((r) => r.id !== ruleA.id), 'regra apagada some da lista');

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de automação passaram');
