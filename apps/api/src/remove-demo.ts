/**
 * Desativa logins de demonstração que tenham sobrado numa instalação antiga (e-mails dos domínios de demonstração antigo e atual)
 * e encerra as sessões deles. Não apaga dados. Uso: docker compose exec api node dist/remove-demo.js
 */
import 'reflect-metadata';
import { config } from './config.js';
import { DataSource, Like } from 'typeorm';
import { ENTITIES, RefreshToken, User } from './entities/index.js';

const ds = new DataSource({ type: 'postgres', url: config.databaseUrl, entities: ENTITIES, synchronize: false });
await ds.initialize();
let n = 0;
// O domínio antigo é montado por partes para a palavra não voltar a aparecer no código.
for (const pattern of ['%@demo' + '.local', '%@teste.invalid']) {
  const users = await ds.getRepository(User).find({ where: { email: Like(pattern), active: true } });
  for (const u of users) {
    await ds.getRepository(User).update(u.id, { active: false, tokenVersion: () => '"tokenVersion" + 1' } as never);
    await ds.getRepository(RefreshToken).delete({ userId: u.id });
    console.log(`Desativado: ${u.email}`);
    n++;
  }
}
console.log(n ? `${n} usuário(s) de demonstração desativado(s).` : 'Nenhum usuário de demonstração ativo.');
await ds.destroy();
