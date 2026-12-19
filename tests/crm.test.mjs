// CRM: campos personalizados, duplicados, mesclagem, linha do tempo e exportação de clientes.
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
    return { status: r.status, data, headers: r.headers };
  }
}
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;
const admin = await login('admin@teste.invalid');
const ana = await login('ana@teste.invalid');

// Campos personalizados
check((await http('POST', '/api/customers/fields', { label: 'Plano', type: 'text' }, ana)).status === 403, 'atendente não cria campos');
const plano = await http('POST', '/api/customers/fields', { label: 'Plano contratado', type: 'select', options: ['Básico', 'Pro'] }, admin);
check(plano.status === 201 && plano.data.key === 'plano_contratado', 'campo de lista criado com chave estável');
check((await http('POST', '/api/customers/fields', { label: 'Plano contratado', type: 'text' }, admin)).status === 409, 'campo repetido recusado');
check((await http('POST', '/api/customers/fields', { label: 'Lista', type: 'select', options: [] }, admin)).status === 400, 'lista sem opções recusada');
await http('POST', '/api/customers/fields', { label: 'Nascimento', type: 'date' }, admin);
await http('POST', '/api/customers/fields', { label: 'Contrato', type: 'number' }, admin);
check((await http('GET', '/api/customers/fields', undefined, ana)).data.length === 3, 'atendente lista os campos');

const mk = (b) => http('POST', '/api/customers', b, ana);
const a = await mk({ name: 'João da Silva', phone: '51 99999-1111', customFields: { plano_contratado: 'Pro', contrato: '1.234,5'.replace('.', '') } });
check(a.status === 201 && a.data.customFields.plano_contratado === 'Pro', 'cliente guarda campo personalizado');
check((await mk({ name: 'X', customFields: { inexistente: '1' } })).status === 400, 'campo desconhecido recusado');
check((await mk({ name: 'X', customFields: { plano_contratado: 'Ouro' } })).status === 400, 'opção fora da lista recusada');
check((await mk({ name: 'X', customFields: { nascimento: '31/12/1990' } })).status === 400, 'data fora do formato recusada');
check((await mk({ name: 'X', customFields: { contrato: 'abc' } })).status === 400, 'número inválido recusado');
const upd = await http('PATCH', `/api/customers/${a.data.id}`, { customFields: { nascimento: '1990-12-31', plano_contratado: '' } }, ana);
check(upd.data.customFields.nascimento === '1990-12-31' && !('plano_contratado' in upd.data.customFields), 'edição altera e vazio apaga o campo');

// Duplicados
const b = await mk({ name: 'Joao da Silva', phone: '51 99999-1111', document: '529.982.247-25' });
const c = await mk({ name: 'JOÃO DA SILVA' });
const solo = await mk({ name: 'Maria Única' });
check((await http('GET', '/api/customers/duplicates', undefined, ana)).status === 403, 'atendente não vê duplicados');
const dups = (await http('GET', '/api/customers/duplicates', undefined, admin)).data;
const ids = dups.flatMap((g) => g.customers.map((x) => x.id));
check(dups.some((g) => g.reason === 'phone') && [a, b].every((x) => ids.includes(x.data.id)), 'mesmo telefone detectado');
check(dups.some((g) => g.reason === 'name' && g.customers.length === 3), 'mesmo nome (sem acento/caixa) detectado');
check(!ids.includes(solo.data.id), 'cadastro único não aparece');

// Mesclagem: b (com documento) absorve a e c; a tem campo personalizado e um contato vinculado
await http('PATCH', `/api/customers/${a.data.id}`, { tagIds: [] }, ana);
check((await http('POST', `/api/customers/${b.data.id}/merge`, { sourceId: a.data.id }, ana)).status === 403, 'atendente não mescla');
check((await http('POST', `/api/customers/${b.data.id}/merge`, { sourceId: b.data.id }, admin)).status === 400, 'não mescla com ele mesmo');
const m = await http('POST', `/api/customers/${b.data.id}/merge`, { sourceId: a.data.id }, admin);
check(m.status === 201 && m.data.id === b.data.id && m.data.customFields.nascimento === '1990-12-31', 'mesclagem herda campos do cadastro absorvido');
check((await http('GET', `/api/customers/${a.data.id}`, undefined, admin)).status === 404, 'cadastro absorvido some');
check((await http('POST', `/api/customers/${b.data.id}/merge`, { sourceId: '00000000-0000-4000-8000-000000000000' }, admin)).status === 404, 'origem inexistente → 404');
await http('POST', `/api/customers/${b.data.id}/merge`, { sourceId: c.data.id }, admin);
check((await http('GET', '/api/customers/duplicates', undefined, admin)).data.length === 0, 'sem duplicados depois de mesclar');

// Linha do tempo
const tl = await http('GET', `/api/customers/${b.data.id}/timeline`, undefined, ana);
check(tl.status === 200 && tl.data.some((e) => e.type === 'record' && e.action === 'customer.merge'), 'linha do tempo registra a mesclagem');

// Exportação
check((await http('GET', '/api/customers/export', undefined, ana)).status === 403, 'atendente não exporta');
await http('POST', '/api/customers', { name: '=HYPERLINK("x")', phone: '51 98888-2222' }, admin);
const csv = await http('GET', '/api/customers/export', undefined, admin);
check(csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type')) && csv.data.startsWith('nome;documento'), 'CSV de clientes com cabeçalho');
check(csv.data.includes('Plano contratado') && csv.data.includes('1990-12-31'), 'colunas dos campos personalizados no CSV');
check(csv.data.includes(`'=HYPERLINK`), 'células com fórmula são neutralizadas');
check(csv.data.includes('529.982.247-25'), 'exportação traz o documento completo');

// Campo removido some dos clientes
const del = await http('DELETE', `/api/customers/fields/${plano.data.id}`, undefined, admin);
check(del.status === 204, 'campo excluído');
check(!('plano_contratado' in (await http('GET', `/api/customers/${b.data.id}`, undefined, admin)).data.customFields), 'valores do campo excluído são limpos');

if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de CRM passaram');
