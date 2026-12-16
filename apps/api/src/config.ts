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

const isProd = process.env.NODE_ENV === 'production';

/** Recusa segredos copiados do arquivo de exemplo ou fracos demais (em produção). */
function secret(name: string): string {
  const v = required(name, 32);
  if (/troque|change-?me|exemplo|example|^(.)\1+$/i.test(v)) {
    throw new Error(`${name} parece um valor de exemplo. Gere um novo com: openssl rand -base64 48`);
  }
  if (isProd && new Set(v).size < 16) {
    throw new Error(`${name} tem pouca variação de caracteres. Gere um novo com: openssl rand -base64 48`);
  }
  return v;
}

if (process.env.JWT_ACCESS_SECRET && process.env.JWT_ACCESS_SECRET === process.env.WEBCHAT_JWT_SECRET) {
  throw new Error('JWT_ACCESS_SECRET e WEBCHAT_JWT_SECRET precisam ser diferentes (gere cada um com: openssl rand -base64 48)');
}
if (isProd && process.env.DB_SYNC === 'true') {
  throw new Error('DB_SYNC=true não é permitido em produção: pode apagar colunas e dados. Use as migrações (DB_SYNC=false).');
}

const encryptionKey = Buffer.from(required('DATA_ENCRYPTION_KEY'), 'base64');
if (encryptionKey.length !== 32) {
  throw new Error('DATA_ENCRYPTION_KEY deve ser 32 bytes em base64 (openssl rand -base64 32)');
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  isProd,
  port: Number(process.env.PORT ?? 3001),
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean),
  publicApiUrl: process.env.PUBLIC_API_URL ?? 'http://localhost:3001',
  databaseUrl: required('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  dbSync: process.env.DB_SYNC === 'true',
  jwtAccessSecret: secret('JWT_ACCESS_SECRET'),
  webchatJwtSecret: secret('WEBCHAT_JWT_SECRET'),
  accessTokenTtlSeconds: 15 * 60,
  refreshTokenTtlDays: 7,
  encryptionKey,
  allowSignup: process.env.ALLOW_SIGNUP === 'true',
  /** Senhas erradas seguidas de um mesmo IP numa conta até bloquear esse IP. */
  maxLoginAttempts: 5,
  lockMinutes: 15,
  /** Códigos 2FA errados aceitos por login (depois, é preciso digitar a senha de novo). */
  mfaAttemptsPerLogin: 5,
  /** Códigos 2FA errados por conta em lockMinutes, somando todos os logins. */
  mfaAttemptsPerAccount: 15,
  /** Erros seguidos de senha atual ou código do 2FA com a sessão aberta (trocar senha, ligar/desligar 2FA) até esperar lockMinutes. */
  sensitiveAttempts: 5,
  /** Mensagens por minuto de um mesmo visitante do webchat. */
  visitorMessagesPerMinute: 20,
  /** Falhas por conta (todos os IPs, 1 h) até exigir aparelho já conectado. */
  accountFailLimit: Number(process.env.LOGIN_ACCOUNT_FAIL_LIMIT ?? 30),
  /** Falhas somadas na empresa (15 min) até exigir aparelho já conectado. */
  tenantFailLimit: Number(process.env.LOGIN_TENANT_FAIL_LIMIT ?? 100),
  /** Quem pode ver e pedir backups do servidor. Vazio = administradores da primeira empresa cadastrada. */
  backupAdminEmails: (process.env.BACKUP_ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /**
   * Administradores da plataforma (quem vende o OmniDesk): criam, suspendem e acompanham as empresas clientes.
   * Vazio = os de BACKUP_ADMIN_EMAILS; se também vazio, os administradores da primeira empresa cadastrada.
   */
  platformAdminEmails: (process.env.PLATFORM_ADMIN_EMAILS || process.env.BACKUP_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Pasta de backups vista pela API (só leitura), para mostrar no painel se os arquivos ainda existem. */
  backupDir: process.env.BACKUP_DIR || null,
  /** Pasta onde a API grava os próprios logs (um arquivo por dia). Vazio = só na saída padrão. */
  logDir: process.env.LOG_DIR || null,
  /** Dias de logs guardados em LOG_DIR. */
  logKeepDays: Math.max(1, Number(process.env.LOG_KEEP_DAYS ?? 30) || 30),
  /**
   * App da Meta do provedor (Vision Networks) para a conexão rápida do WhatsApp (Embedded Signup).
   * Com os três definidos, o painel mostra o botão "Conectar com o Facebook".
   */
  meta: {
    appId: process.env.META_APP_ID?.trim() || null,
    appSecret: process.env.META_APP_SECRET?.trim() || null,
    signupConfigId: process.env.META_SIGNUP_CONFIG_ID?.trim() || null,
    /** Token que você inventa e cola no painel da Meta ao configurar o webhook do app (/api/webhooks/whatsapp/app). */
    webhookVerifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN?.trim() || null,
  },
};
