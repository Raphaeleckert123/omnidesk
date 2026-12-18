/**
 * Envia o template "hello_world" da Meta para conferir o token e o número do canal de WhatsApp.
 * Uso: node dist/whatsapp-test.js 5511999998888 ["nome do canal"]
 * As credenciais vêm do canal cadastrado no painel (Canais) e nunca são mostradas.
 */
import 'reflect-metadata';
import { config } from './config.js';
import { DataSource } from 'typeorm';
import { Channel, ENTITIES } from './entities/index.js';
import { WhatsAppClient } from './whatsapp/whatsapp.client.js';

const to = (process.argv[2] ?? '').replace(/\D/g, '');
const name = process.argv[3];

async function main(): Promise<string> {
  if (!/^\d{8,15}$/.test(to)) throw new Error('Informe o número com código do país e DDD. Ex.: node dist/whatsapp-test.js 5511999998888');
  const ds = await new DataSource({ type: 'postgres', url: config.databaseUrl, entities: ENTITIES }).initialize();
  try {
    const repo = ds.getRepository(Channel);
    const channels = await repo.findBy({ type: 'whatsapp', active: true, ...(name ? { name } : {}) });
    if (!channels.length) throw new Error('Nenhum canal de WhatsApp ativo encontrado. Cadastre em Canais, no painel.');
    if (channels.length > 1) throw new Error(`Há mais de um canal: informe o nome. Canais: ${channels.map((c) => `"${c.name}"`).join(', ')}`);
    const id = await new WhatsAppClient(repo).send(channels[0]!.id, to, {
      type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } },
    });
    return `hello_world aceito pela Meta, pelo canal "${channels[0]!.name}". ID: ${id}`;
  } finally {
    await ds.destroy();
  }
}

main().then(console.log).catch((err: Error) => {
  console.error(`Não foi possível enviar: ${err.message}`);
  process.exitCode = 1;
});
