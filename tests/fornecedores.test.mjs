// Cadastro de fornecedores: validação, documento único e mascarado, busca, permissões, isolamento entre empresas e auditoria.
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
const login = async (email, password = process.env.SEED_PASSWORD) => (await http('POST', '/api/auth/login', { email, password })).data.accessToken;
const admin = await login('admin@teste.invalid');
const sup = await login('supervisor@teste.invalid');
const ana = await login('ana@teste.invalid');
const su = await http('POST', '/api/auth/signup', { companyName: 'Outra Empresa', name: 'Dona', email: 'dona@fornecedores.local', password: 'Outra@123456' });
const outra = su.data.accessToken ?? (await login('dona@fornecedores.local', 'Outra@123456'));
check(!!outra, 'segunda empresa criada para o teste de isolamento');

check((await http('GET', '/api/suppliers')).status === 401, 'rota exige login');
check((await http('POST', '/api/suppliers', { name: '' }, ana)).status === 400, 'nome obrigatório');
check((await http('POST', '/api/suppliers', { name: 'X', document: '123' }, ana)).status === 400, 'documento inválido recusado');
check((await http('POST', '/api/suppliers', { name: 'X', email: 'nao-e-email' }, ana)).status === 400, 'e-mail inválido recusado');
check((await http('POST', '/api/suppliers', { name: 'X', phone: '12' }, ana)).status === 400, 'telefone inválido recusado');

const CNPJ = '11.222.333/0001-81';
const created = await http('POST', '/api/suppliers', {
  name: 'Papelaria Central Ltda', tradeName: 'Papelaria Central', document: CNPJ, phone: '51 99999-0000', email: 'Vendas@Central.test',
  contactName: 'Marta', category: 'Papelaria', address: 'Rua A, 10', notes: 'Prazo 30 dias',
}, ana);
check(created.status === 201 && created.data.active === true, 'atendente cadastra fornecedor');
check(created.data.email === 'vendas@central.test' && created.data.phone === '5551999990000', 'e-mail e telefone normalizados');
check(/•/.test(created.data.document) && !created.data.document.includes('222'), 'atendente vê o documento mascarado');
const id = created.data.id;
check((await http('GET', `/api/suppliers/${id}`, undefined, sup)).data.document === CNPJ, 'supervisor vê o documento completo');
check((await http('POST', '/api/suppliers', { name: 'Outro', document: '11222333000181' }, ana)).status === 409, 'documento duplicado é recusado');

// Documento cifrado no banco
const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const row = (await db.query('SELECT document, notes FROM suppliers WHERE id = $1', [id])).rows[0];
check(!row.document.includes('11222333') && row.document.startsWith('enc1:') && row.notes.startsWith('enc1:'), 'documento e observações ficam cifrados no banco');

// Busca
const find = async (q) => (await http('GET', `/api/suppliers?q=${encodeURIComponent(q)}`, undefined, ana)).data.items.map((s) => s.id);
check((await find('central')).includes(id), 'busca por nome');
check((await find('marta')).includes(id), 'busca pela pessoa de contato');
check((await find('11.222.333/0001-81')).includes(id), 'busca por CNPJ');
check((await find('99999')).includes(id), 'busca por telefone');
check(!(await find('zzzz')).includes(id), 'busca sem resultado');
check((await http('GET', '/api/suppliers/categories', undefined, ana)).data.includes('Papelaria'), 'lista as categorias usadas');
check((await http('GET', '/api/suppliers?category=Papelaria', undefined, ana)).data.total >= 1, 'filtro por categoria');

// Edição
const up = await http('PATCH', `/api/suppliers/${id}`, { active: false, document: created.data.document, contactName: 'Marta Souza' }, ana);
check(up.status === 200 && up.data.active === false && up.data.contactName === 'Marta Souza', 'edita e inativa');
check((await http('GET', `/api/suppliers/${id}`, undefined, sup)).data.document === CNPJ, 'reenviar a máscara não apaga o documento');
check((await http('GET', '/api/suppliers?active=true', undefined, ana)).data.items.every((s) => s.id !== id), 'filtro de ativos esconde o inativo');
check((await http('PATCH', `/api/suppliers/${id}`, { document: null }, sup)).data.hasDocument === false, 'documento pode ser removido');

// Isolamento entre empresas
{
  check((await http('GET', `/api/suppliers/${id}`, undefined, outra)).status === 404, 'outra empresa não acessa o fornecedor');
  check((await http('PATCH', `/api/suppliers/${id}`, { name: 'invadido' }, outra)).status === 404, 'outra empresa não edita');
  check((await http('DELETE', `/api/suppliers/${id}`, undefined, outra)).status === 404, 'outra empresa não exclui');
  check(!(await http('GET', '/api/suppliers', undefined, outra)).data.items.some((s) => s.id === id), 'lista da outra empresa não mostra');
}

// Exclusão e auditoria
check((await http('DELETE', `/api/suppliers/${id}`, undefined, ana)).status === 403, 'atendente não exclui');
check((await http('DELETE', `/api/suppliers/${id}`, undefined, admin)).status === 204, 'administrador exclui');
check((await http('GET', `/api/suppliers/${id}`, undefined, admin)).status === 404, 'fornecedor excluído some');
const acts = (await db.query("SELECT action FROM audit_logs WHERE entity = 'supplier' AND \"entityId\" = $1", [id])).rows.map((r) => r.action);
check(['supplier.create', 'supplier.update', 'supplier.delete'].every((a) => acts.includes(a)), 'criação, edição e exclusão ficam na auditoria');
await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de fornecedores passaram');
