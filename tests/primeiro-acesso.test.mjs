// Instalação nova, SEM seed: não existe login de demonstração; o primeiro administrador é criado em /api/auth/setup
// com o código de instalação (SETUP_CODE) e só uma vez. Precisa da API com banco vazio e SETUP_CODE definido.
const API = process.env.API_URL ?? 'http://localhost:3001';
const CODE = process.env.SETUP_CODE;
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
let n = 0;
// Cada pedido sai de um IP diferente (X-Forwarded-For), para o limite por IP não mascarar o que se quer testar
const post = async (path, body) => {
  const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${++n}` }, body: JSON.stringify(body) });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};
const cfg = async () => (await (await fetch(API + '/api/auth/config')).json());
if (!CODE) { console.log('FALHA defina SETUP_CODE'); process.exit(1); }

check((await cfg()).setupRequired === true, 'banco vazio: o sistema pede o primeiro acesso');
for (const [email, password] of [['admin@demo' + '.local', 'Senha!Antiga123'], ['admin@teste.invalid', 'Senha!Antiga123'], ['admin@exemplo.com', 'Admin@12345']]) {
  check((await post('/api/auth/login', { email, password })).status === 401, `sem login de demonstração (${email})`);
}
const body = { companyName: 'Empresa Real', name: 'Primeiro Admin', email: 'dono@empresa-real.test', password: 'Senha!Forte123' };
check((await post('/api/auth/setup', { ...body, setupCode: 'codigo-errado-123' })).status === 403, 'código de instalação errado é recusado');
check((await post('/api/auth/setup', body)).status === 400, 'sem o código de instalação é recusado');
check((await cfg()).setupRequired === true, 'tentativas erradas não consomem o primeiro acesso');
check((await post('/api/auth/setup', { ...body, setupCode: CODE, password: 'fraca' })).status === 400, 'senha fraca é recusada');

// Corrida: vários pedidos ao mesmo tempo, só um vira administrador
const race = await Promise.all(Array.from({ length: 6 }, (_, i) => post('/api/auth/setup', { ...body, email: `admin${i}@empresa-real.test`, setupCode: CODE })));
const wins = race.filter((r) => r.status === 201 || r.status === 200);
check(wins.length === 1, `6 pedidos simultâneos: exatamente 1 cria o administrador (criou ${wins.length})`);
check(race.filter((r) => r.status === 409).length === 5, `os outros 5 recusados com 409 (já configurado): ${race.map((r) => r.status).join(',')}`);
const winner = wins[0]?.data;
check(!!winner?.accessToken && winner?.user?.role === 'admin', 'o primeiro usuário é administrador');
check((await cfg()).setupRequired === false, 'depois de configurado, setupRequired = false');
check((await post('/api/auth/setup', { ...body, email: 'outro@empresa-real.test', setupCode: CODE })).status === 409, 'segundo setup, mesmo com o código certo, é recusado');

const me = await fetch(API + '/api/auth/me', { headers: { Authorization: `Bearer ${winner.accessToken}` } });
check(me.status === 200, 'sessão do administrador criado funciona');
process.exit(fails ? 1 : 0);
