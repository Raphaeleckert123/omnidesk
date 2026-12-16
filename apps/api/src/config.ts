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

const encryptionKey = Buffer.from(required('DATA_ENCRYPTION_KEY'), 'base64');
if (encryptionKey.length !== 32) {
  throw new Error('DATA_ENCRYPTION_KEY deve ser 32 bytes em base64 (openssl rand -base64 32)');
}

// ---- PABX virtual (Asterisk via ARI). Sem ARI_URL, o canal de voz fica desligado. ----
const ariUrls = (process.env.ARI_URL ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
const ariPassword = process.env.ARI_PASSWORD ?? '';
if (ariUrls.length && (ariPassword.length < 24 || /troque|exemplo|change/i.test(ariPassword))) {
  throw new Error('ARI_PASSWORD ausente ou fraca (mínimo 24 caracteres). Gere com: openssl rand -hex 24');
}
const publicApi = process.env.PUBLIC_API_URL ?? 'http://localhost:3001';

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
  /** Mensagens por minuto de um mesmo visitante do webchat. */
  visitorMessagesPerMinute: 20,
  /** Falhas por conta (todos os IPs, 1 h) até exigir aparelho já conectado. */
  accountFailLimit: Number(process.env.LOGIN_ACCOUNT_FAIL_LIMIT ?? 30),
  /** Falhas somadas na empresa (15 min) até exigir aparelho já conectado. */
  tenantFailLimit: Number(process.env.LOGIN_TENANT_FAIL_LIMIT ?? 100),
  voice: {
    enabled: ariUrls.length > 0,
    /** Um endereço por servidor Asterisk (separados por vírgula). */
    ariUrls,
    ariUser: process.env.ARI_USER || 'omnidesk',
    ariPassword,
    app: 'omnidesk',
    /** Pasta compartilhada com o Asterisk onde a API grava troncos e ramais (pjsip_omnidesk.conf). */
    configDir: process.env.VOIP_CONFIG_DIR || '/app/voip/config',
    /** Pasta compartilhada com o Asterisk onde ficam os áudios da URA. */
    soundsDir: process.env.VOIP_SOUNDS_DIR || '/app/voip/sounds',
    /** Endereço WebSocket (WSS) que o softphone do painel usa para registrar o ramal. */
    sipWsUrl: process.env.VOIP_SIP_WS_URL || `${publicApi.replace(/^http/, 'ws')}/sip`,
    /** Domínio SIP dos ramais dos atendentes. */
    sipDomain: process.env.VOIP_SIP_DOMAIN || (() => { try { return new URL(publicApi).hostname; } catch { return 'omnidesk'; } })(),
    /** Como o Asterisk chama o ramal do atendente. Com proxy SIP (Kamailio) na frente: PJSIP/kamailio/sip:{endpoint}@kamailio */
    agentDial: process.env.VOIP_AGENT_DIAL || 'PJSIP/{endpoint}',
    /**
     * Redes internas que podem falar SIP com o Asterisk além das operadoras: o Caddy (WebSocket dos ramais) e a
     * própria máquina. Todo o resto é recusado pela ACL do PJSIP.
     */
    trustedNets: (process.env.VOIP_SIP_TRUSTED_NETS || '127.0.0.0/8,172.16.0.0/12').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
    /** Servidores STUN/TURN para o navegador (JSON). Na rede local/VPN normalmente não precisa. */
    iceServers: (() => { try { return JSON.parse(process.env.VOIP_ICE_SERVERS || '[]'); } catch { return []; } })() as unknown[],
  },
  /** Quem pode ver e pedir backups do servidor. Vazio = administradores da primeira empresa cadastrada. */
  backupAdminEmails: (process.env.BACKUP_ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Pasta de backups vista pela API (só leitura), para mostrar no painel se os arquivos ainda existem. */
  backupDir: process.env.BACKUP_DIR || null,
  /** Pasta onde a API grava os próprios logs (um arquivo por dia). Vazio = só na saída padrão. */
  logDir: process.env.LOG_DIR || null,
  /**
   * Armazenamento externo compatível com S3 para anexos (cifrados antes de sair do servidor). Sem MEDIA_S3_BUCKET,
   * tudo fica no disco (MEDIA_DIR). MEDIA_S3_SCOPE=recordings (padrão) manda só as gravações de chamadas; all = todos.
   */
  mediaS3: process.env.MEDIA_S3_BUCKET ? {
    endpoint: process.env.MEDIA_S3_ENDPOINT || `https://s3.${process.env.MEDIA_S3_REGION || 'us-east-1'}.amazonaws.com`,
    region: process.env.MEDIA_S3_REGION || 'us-east-1',
    bucket: process.env.MEDIA_S3_BUCKET,
    accessKey: process.env.MEDIA_S3_ACCESS_KEY ?? '',
    secretKey: process.env.MEDIA_S3_SECRET_KEY ?? '',
    pathStyle: (process.env.MEDIA_S3_PATH_STYLE ?? 'true') !== 'false',
    prefix: (process.env.MEDIA_S3_PREFIX ?? 'omnidesk/').replace(/^\/+/, ''),
    scope: process.env.MEDIA_S3_SCOPE === 'all' ? 'all' as const : 'recordings' as const,
  } : null,
  /** Dias de logs guardados em LOG_DIR. */
  logKeepDays: Math.max(1, Number(process.env.LOG_KEEP_DAYS ?? 30) || 30),
};
