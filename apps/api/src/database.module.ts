import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { fileURLToPath } from 'node:url';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { config } from './config.js';
import { ENTITIES } from './entities/index.js';

/** Várias instâncias da API ligando juntas: uma por vez confere e aplica as migrações (as outras esperam e já acham o banco pronto). */
async function connectInTurn(options: DataSourceOptions): Promise<DataSource> {
  const gate = await new DataSource({ type: 'postgres', url: config.databaseUrl }).initialize();
  const lock = gate.createQueryRunner(); // a trava vale enquanto esta conexão estiver aberta
  try {
    await lock.query('SELECT pg_advisory_lock(727002)');
    return await new DataSource(options).initialize();
  } finally {
    await lock.release().catch(() => undefined);
    await gate.destroy().catch(() => undefined);
  }
}

@Global()
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => ({
        type: 'postgres',
        url: config.databaseUrl,
        entities: ENTITIES,
        // Desenvolvimento: DB_SYNC=true cria as tabelas sozinho. Produção: DB_SYNC=false aplica as migrações versionadas.
        synchronize: config.dbSync,
        migrations: [fileURLToPath(new URL('./migrations/*.js', import.meta.url))],
        migrationsRun: !config.dbSync,
        logging: ['error'],
      }),
      dataSourceFactory: (options) => connectInTurn(options!),
    }),
    TypeOrmModule.forFeature(ENTITIES),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
