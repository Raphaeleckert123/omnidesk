import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { ENTITIES } from './entities/index.js';

@Global()
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: config.databaseUrl,
      entities: ENTITIES,
      // Desenvolvimento: DB_SYNC=true cria as tabelas sozinho. Produção: DB_SYNC=false aplica as migrações versionadas.
      synchronize: config.dbSync,
      migrations: [fileURLToPath(new URL('./migrations/*.js', import.meta.url))],
      migrationsRun: !config.dbSync,
      logging: ['error'],
    }),
    TypeOrmModule.forFeature(ENTITIES),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
