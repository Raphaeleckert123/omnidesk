// Carrega e valida variáveis de ambiente. Falha cedo se algo crítico estiver ausente.
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

function required(name: string, minLength = 1): string {
  const v = process.env[name];
  if (!v || v.length < minLength) {
    throw new Error(`Variável de ambiente ${name} ausente ou curta demais (mínimo ${minLength} caracteres)`);
  }
  return v;
}

const encryptionKey = Buffer.from(required('DATA_ENCRYPTION_KEY'), 'base64');
if (encryptionKey.length !== 32) {
  throw new Error('DATA_ENCRYPTION_KEY deve ser 32 bytes em base64 (openssl rand -base64 32)');
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT ?? 3001),
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean),
  publicApiUrl: process.env.PUBLIC_API_URL ?? 'http://localhost:3001',
  databaseUrl: required('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  dbSync: process.env.DB_SYNC === 'true',
  jwtAccessSecret: required('JWT_ACCESS_SECRET', 32),
  webchatJwtSecret: required('WEBCHAT_JWT_SECRET', 32),
  accessTokenTtlSeconds: 15 * 60,
  refreshTokenTtlDays: 7,
  encryptionKey,
  allowSignup: process.env.ALLOW_SIGNUP === 'true',
  maxLoginAttempts: 5,
  lockMinutes: 15,
};
