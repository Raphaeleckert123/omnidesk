// Carrega e valida variáveis de ambiente. Falha cedo se algo crítico estiver ausente.
import { createSecretKey } from 'node:crypto';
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

// ---- PABX virtual (Asterisk via ARI). Sem ARI_URL, o canal de voz fica desligado. ----
const ariUrls = (process.env.ARI_URL ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
const ariPassword = process.env.ARI_PASSWORD ?? '';
if (ariUrls.length && (ariPassword.length < 24 || /troque|exemplo|change/i.test(ariPassword))) {
  throw new Error('ARI_PASSWORD ausente ou fraca (mínimo 24 caracteres). Gere com: openssl rand -hex 24');
}
const publicApi = process.env.PUBLIC_API_URL ?? 'http://localhost:3001';

/** Endereço do proxy SIP: host ou IP, com porta opcional. Vai no arquivo do Asterisk, então só aceita o formato exato. */
function sipProxy(v: string | undefined): string {
  if (!v) return '';
  if (!/^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(v)) throw new Error('VOIP_SIP_PROXY inválido: use host ou host:porta');
  return v;
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  isProd,
  port: Number(process.env.PORT ?? 3001),
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean),
  publicApiUrl: process.env.PUBLIC_API_URL ?? 'http://localhost:3001',
  /** Chave do canal de webchat aberto pelo endereço curto /chat. Vazio = desligado. */
  chatPageChannel: process.env.CHAT_PAGE_CHANNEL?.trim() || null,
  /** Nome e contato mostrados na política de privacidade pública. Sem os dois, a página fica desligada. */
  privacyPage: { name: process.env.PRIVACY_NAME?.trim() ?? '', contact: process.env.PRIVACY_CONTACT?.trim() ?? '' },
  databaseUrl: required('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  dbSync: process.env.DB_SYNC === 'true',
  jwtAccessSecret: secret('JWT_ACCESS_SECRET'),
  /** O mesmo segredo já pronto para conferir tokens (é feito em todo pedido; a partir do texto custa bem mais). */
  jwtAccessKey: createSecretKey(Buffer.from(secret('JWT_ACCESS_SECRET'))),
  webchatJwtSecret: secret('WEBCHAT_JWT_SECRET'),
  accessTokenTtlSeconds: 15 * 60,
  refreshTokenTtlDays: 7,
  encryptionKey,
  allowSignup: process.env.ALLOW_SIGNUP === 'true',
  /** Código exigido no primeiro acesso (/setup). Vazio = sorteado a cada subida e mostrado no log do servidor. */
  setupCode: process.env.SETUP_CODE?.trim() || undefined,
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
    /** Como as gravações novas são guardadas: opus (compactada, ~1/8 do tamanho) ou wav (como sai do Asterisk). */
    recordingFormat: process.env.RECORDING_FORMAT?.trim().toLowerCase() === 'wav' ? 'wav' : 'opus',
    /** Endereço WebSocket (WSS) que o softphone do painel usa para registrar o ramal. */
    sipWsUrl: process.env.VOIP_SIP_WS_URL || `${publicApi.replace(/^http/, 'ws')}/sip`,
    /** Domínio SIP dos ramais dos atendentes. */
    sipDomain: process.env.VOIP_SIP_DOMAIN || (() => { try { return new URL(publicApi).hostname; } catch { return 'omnidesk'; } })(),
    /**
     * Proxy SIP (Kamailio, ver deploy/kamailio) na frente dos Asterisk: "endereço" ou "endereço:porta" que os Asterisk
     * usam para falar com ele. Com ele, operadora e ramais falam com o Kamailio, e não direto com cada Asterisk.
     */
    sipProxy: sipProxy(process.env.VOIP_SIP_PROXY),
    /** Segredo dividido com o Kamailio (KAMAILIO_SECRET) para assinar a senha temporária dos ramais. */
    kamailioSecret: process.env.VOIP_KAMAILIO_SECRET || '',
    /** Validade da senha temporária do ramal no Kamailio (o painel pede outra sozinho quando vence). */
    kamailioCredentialTtlSec: Math.max(600, Number(process.env.VOIP_KAMAILIO_CREDENTIAL_TTL) || 12 * 3600),
    /** Como o Asterisk chama o ramal do atendente. Com Kamailio, liga pelo Kamailio, onde o ramal estiver registrado. */
    agentDial: process.env.VOIP_AGENT_DIAL || (process.env.VOIP_SIP_PROXY ? `PJSIP/kamailio/sip:{endpoint}@${sipProxy(process.env.VOIP_SIP_PROXY)}` : 'PJSIP/{endpoint}'),
    /**
     * Telefone de mesa e ATA: redes de onde esses aparelhos registram (IP ou faixa, ex.: 192.168.0.0/24). Vazio =
     * recurso desligado. O que se digita no aparelho como servidor vai em VOIP_DEVICE_HOST.
     */
    deviceNets: (process.env.VOIP_DEVICE_NETS || '').split(/[\s,]+/).filter(Boolean),
    deviceHost: process.env.VOIP_DEVICE_HOST?.trim() || '',
    /** Grava as ligações entre ramais (padrão: sim). VOIP_RECORD_INTERNAL=false desliga. */
    recordInternal: process.env.VOIP_RECORD_INTERNAL !== 'false',
    /** Hosts/IPs de operadora que o administrador do servidor libera (rede local em instalação compartilhada, ou
     *  a mesma operadora em duas empresas). */
    trunkAllow: (process.env.VOIP_TRUNK_ALLOW || '').split(/[\s,]+/).filter(Boolean),
    /** Chamadas recebidas ao mesmo tempo: por linha (quando o canal não diz), por empresa e na instalação. */
    maxCallsPerTrunk: Number(process.env.VOIP_TRUNK_MAX_CALLS) || 100,
    maxCallsPerTenant: Number(process.env.VOIP_MAX_CALLS_PER_TENANT) || 1000,
    maxCalls: Number(process.env.VOIP_MAX_CALLS) || 2000,
    /** Ligações do mesmo número na mesma linha a cada 10 minutos. */
    callsPerNumber: Number(process.env.VOIP_CALLS_PER_NUMBER) || 30,
    /**
     * Redes internas que podem falar SIP com o Asterisk além das operadoras: o Caddy (WebSocket dos ramais) e a
     * própria máquina. Todo o resto é recusado pela ACL do PJSIP.
     * Com Kamailio e sem redes informadas pelo operador, só o próprio proxy fala SIP com o Asterisk.
     */
    trustedNetsSet: !!process.env.VOIP_SIP_TRUSTED_NETS?.trim(),
    trustedNets: (process.env.VOIP_SIP_TRUSTED_NETS || '127.0.0.0/8,172.16.0.0/12').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
    /** Servidores STUN/TURN para o navegador (JSON). Na rede local/VPN normalmente não precisa. */
    iceServers: (() => { try { return JSON.parse(process.env.VOIP_ICE_SERVERS || '[]'); } catch { return []; } })() as unknown[],
  },
  /** Quem pode ver e pedir backups do servidor. Vazio = ninguém pelo painel. */
  backupAdminEmails: (process.env.BACKUP_ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /**
   * Administradores da plataforma (quem vende o OmniDesk): criam, suspendem e acompanham as empresas clientes.
   * Vazio = os de BACKUP_ADMIN_EMAILS; se os dois estiverem vazios, ninguém.
   */
  platformAdminEmails: (process.env.PLATFORM_ADMIN_EMAILS || process.env.BACKUP_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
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
    pathStyle: (process.env.MEDIA_S3_PATH_STYLE || 'true') !== 'false',
    prefix: (process.env.MEDIA_S3_PREFIX || 'omnidesk/').replace(/^\/+/, ''),
    scope: process.env.MEDIA_S3_SCOPE === 'all' ? 'all' as const : 'recordings' as const,
  } : null,
  /** Dias de logs guardados em LOG_DIR. */
  logKeepDays: Math.max(1, Number(process.env.LOG_KEEP_DAYS ?? 30) || 30),
  /**
   * App da Meta de quem hospeda o servidor, para a conexão rápida do WhatsApp (Embedded Signup).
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

if (config.voice.sipProxy && !/^[A-Za-z0-9_-]{32,}$/.test(config.voice.kamailioSecret)) {
  throw new Error('Com VOIP_SIP_PROXY, defina VOIP_KAMAILIO_SECRET (32+ letras, números, _ ou -), igual ao KAMAILIO_SECRET do Kamailio');
}
