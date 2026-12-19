/**
 * SÓ PARA DESENVOLVIMENTO E TESTES. Cria uma empresa de teste com usuários, setores, canal de webchat e respostas rápidas.
 * Nunca rode em produção: em instalação real o primeiro administrador é criado pela tela /setup.
 * Exige ALLOW_DEMO_SEED=true e SEED_PASSWORD (não existe senha padrão). Não faz nada se a empresa já existir.
 */
import 'reflect-metadata';
import { config } from './config.js';
import * as argon2 from 'argon2';
import { DataSource } from 'typeorm';
import { randomToken } from './common/crypto.js';
import { Channel, Department, DepartmentMember, ENTITIES, QuickReply, Tenant, User } from './entities/index.js';

if (process.env.ALLOW_DEMO_SEED !== 'true' || !process.env.SEED_PASSWORD) {
  console.error('Seed de teste desativado. Para desenvolvimento: ALLOW_DEMO_SEED=true SEED_PASSWORD=<senha forte> npm run seed.\nEm produção use a tela /setup.');
  process.exit(1);
}
const DEMO_PASSWORD = process.env.SEED_PASSWORD;

const ds = new DataSource({ type: 'postgres', url: config.databaseUrl, entities: ENTITIES, synchronize: config.dbSync });
await ds.initialize();

if (await ds.getRepository(Tenant).existsBy({ slug: 'demo' })) {
  console.log('Empresa demo já existe. Nada a fazer.');
  const ch = await ds.getRepository(Channel).findOneBy({ type: 'webchat' });
  if (ch) console.log(`Webchat: ${config.publicApiUrl}/demo.html?channel=${ch.publicKey}`);
  await ds.destroy();
  process.exit(0);
}

await ds.transaction(async (em) => {
  const tenant = await em.save(Tenant, em.create(Tenant, { name: 'Empresa Demo', slug: 'demo' }));
  const hash = await argon2.hash(DEMO_PASSWORD, { type: argon2.argon2id });
  const mk = (name: string, email: string, role: User['role']) =>
    em.save(User, em.create(User, { tenantId: tenant.id, name, email, passwordHash: hash, role, agentStatus: 'available' }));

  const admin = await mk('Administrador', 'admin@teste.invalid', 'admin');
  const sup = await mk('Sofia Supervisora', 'supervisor@teste.invalid', 'supervisor');
  const ana = await mk('Ana Atendente', 'ana@teste.invalid', 'agent');
  const bruno = await mk('Bruno Atendente', 'bruno@teste.invalid', 'agent');

  const dept = (name: string, position: number) => em.save(Department, em.create(Department, { tenantId: tenant.id, name, position, distribution: 'least_busy' }));
  const comercial = await dept('Comercial', 1);
  const suporte = await dept('Suporte Técnico', 2);
  const financeiro = await dept('Financeiro', 3);

  const members: [Department, User][] = [
    [comercial, ana], [suporte, ana], [suporte, bruno], [financeiro, bruno],
    [comercial, sup], [suporte, sup], [financeiro, sup], [comercial, admin],
  ];
  await em.insert(DepartmentMember, members.map(([d, u]) => ({ departmentId: d.id, userId: u.id, tenantId: tenant.id })));

  const channel = await em.save(Channel, em.create(Channel, {
    tenantId: tenant.id, type: 'webchat', name: 'Chat do site', publicKey: randomToken(24),
    settings: { greeting: 'Olá! Bem-vindo(a) à Empresa Demo. 👋', departmentMenu: true, color: '#2563eb' },
  }));

  await em.insert(QuickReply, [
    { tenantId: tenant.id, shortcut: 'ola', body: 'Olá! Tudo bem? Como posso ajudar?' },
    { tenantId: tenant.id, shortcut: 'aguarde', body: 'Um momento, por favor, estou verificando.' },
    { tenantId: tenant.id, shortcut: 'obrigado', body: 'Obrigado pelo contato! Posso ajudar em algo mais?' },
  ]);

  console.log('\nEmpresa de teste criada.');
  console.log(`Senha de todos os usuários: ${DEMO_PASSWORD}`);
  console.log('  admin@teste.invalid (administrador)');
  console.log('  supervisor@teste.invalid (supervisora)');
  console.log('  ana@teste.invalid / bruno@teste.invalid (atendentes)');
  console.log(`\nTeste o webchat em: ${config.publicApiUrl}/demo.html?channel=${channel.publicKey}\n`);
});

await ds.destroy();
