// DataSource usado pela CLI do TypeORM (migrações). Em produção use DB_SYNC=false e rode: npm run migration:run
import 'reflect-metadata';
import { config } from './config.js';
import { DataSource } from 'typeorm';
import { ENTITIES } from './entities/index.js';

export default new DataSource({
  type: 'postgres',
  url: config.databaseUrl,
  entities: ENTITIES,
  migrations: ['dist/migrations/*.js'],
  synchronize: false,
});
