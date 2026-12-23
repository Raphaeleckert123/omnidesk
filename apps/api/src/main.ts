import 'reflect-metadata';
import { config } from './config.js';
import { Logger, ValidationPipe } from '@nestjs/common';
import { AbuseGuardService } from './security/abuse-guard.service.js';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { finalHandlers, SafeExceptionFilter } from './common/safe-exception.filter.js';
import { isPanelAllowed, isPublicPath, PANEL_DENIED, panelRestricted, trustProxy } from './common/network.js';
import helmet from 'helmet';
import { join } from 'node:path';
import { AppModule } from './app.module.js';
import { managed, startEngine, trackRequests } from './engines/engine.js';
import { FileLogger } from './common/file-logger.js';
import { RedisIoAdapter } from './realtime/redis-io.adapter.js';

async function bootstrap() {
  // Com LOG_DIR, os logs também vão para arquivos diários (entram no backup).
  const fileLogger = config.logDir ? new FileLogger(config.logDir, config.logKeepDays) : undefined;
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bodyParser: true,
    ...(fileLogger ? { logger: fileLogger } : {}),
  });
  const logger = new Logger('Bootstrap');

  // Confia apenas em proxies da rede local (Caddy, Next.js) para obter o IP real do cliente.
  app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');
  if (managed) app.use(trackRequests);

  // Abuso: IP já sinalizado fica bloqueado por um tempo, sem aviso: as respostas passam a demorar e vêm como 404 comum.
  // Caminhos de varredura que não existem aqui também sinalizam o IP; arquivos de configuração "existem" com conteúdo de isca.
  const abuse = app.get(AbuseGuardService);
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (await abuse.isBanned(req.ip)) {
        await abuse.tarpit();
        return void res.status(404).json({ statusCode: 404, message: 'Not Found' });
      }
      if (abuse.isProbePath(req.path)) {
        await abuse.trip('probe', req.ip, { path: req.path.slice(0, 120) });
        const decoy = abuse.decoyFor(req.path);
        if (decoy) return void res.status(200).type(decoy.type).send(decoy.body);
        await abuse.tarpit();
        return void res.status(404).json({ statusCode: 404, message: 'Not Found' });
      }
    } catch { /* a detecção nunca derruba a requisição */ }
    next();
  });
  app.useBodyParser('json', { limit: '256kb' });

  app.use(
    helmet({
      // O widget é carregado em sites de clientes, então precisa ser servido entre origens.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          imgSrc: ["'self'", 'data:'],
          // Sem HTTPS (rede local), esta regra faria o navegador pedir widget.js por https:// e a página não abriria.
          ...(config.publicApiUrl.startsWith('http://') ? { upgradeInsecureRequests: null } : {}),
        },
      },
    }),
  );
  app.use(cookieParser());

  // Painel e API interna só pela rede da empresa / VPN (PANEL_ALLOWED_NETWORKS).
  // Webchat, webhook do WhatsApp, mídia assinada e /health continuam abertos.
  if (panelRestricted) logger.log('Painel restrito às redes em PANEL_ALLOWED_NETWORKS');
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isPublicPath(req.path) || isPanelAllowed(req.ip)) return next();
    res.status(403).json({ statusCode: 403, message: PANEL_DENIED });
  });

  // Endereço curto da página de chat, fácil de digitar no celular: /chat abre o canal de CHAT_PAGE_CHANNEL.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path !== '/chat' || !config.chatPageChannel) return next();
    res.redirect(`/chat.html?channel=${encodeURIComponent(config.chatPageChannel)}`);
  });

  // CORS: API pública do webchat aceita qualquer site; o restante só as origens do painel.
  app.enableCors((req: { url?: string }, cb: (err: Error | null, opts: object) => void) => {
    if (req.url?.startsWith('/api/public/')) return cb(null, { origin: true, credentials: false });
    cb(null, { origin: config.corsOrigins, credentials: true });
  });

  app.setGlobalPrefix('api');
  app.useGlobalFilters(new SafeExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useStaticAssets(join(process.cwd(), 'public'), { index: false, maxAge: config.isProd ? '1h' : 0 });
  // No contêiner a API é o processo 1, que ignora o sinal que o Nest reenvia no fim: sem o process.exit ela solta tudo,
  // mas fica viva até o Docker matar (10 s parada em cada atualização).
  app.enableShutdownHooks([], { useProcessExit: true });

  const io = new RedisIoAdapter(app, config.redisUrl);
  await io.connect();
  app.useWebSocketAdapter(io);

  // Depois das rotas: o que nenhuma rota atendeu (ex.: "/") e os erros que escapam do Nest saem em JSON genérico, nunca na página padrão do Express.
  await app.init();
  const { notFound, onError } = finalHandlers();
  app.use(notFound);
  app.use(onError);

  // O proxy guarda a conexão ociosa por 2 minutos. Se a API fechasse antes (o padrão do Node são 5 s), um envio que caísse
  // no mesmo instante voltaria com erro 502.
  app.getHttpServer().keepAliveTimeout = 125_000;

  // Com gerente, é ele quem atende a porta da API e entrega as conexões; aqui só uma porta interna qualquer.
  if (managed) {
    await app.listen(0, '127.0.0.1');
    startEngine(app, io);
    return;
  }

  // '::' aceita IPv6 e IPv4 (dual-stack). Em sistemas sem IPv6, cai para só IPv4.
  const host = process.env.HOST;
  try {
    await app.listen(config.port, host ?? '::');
  } catch (err) {
    if (host || (err as NodeJS.ErrnoException).code !== 'EAFNOSUPPORT') throw err;
    logger.warn('IPv6 indisponível neste sistema; escutando só em IPv4');
    await app.listen(config.port, '0.0.0.0');
  }
  startEngine(app, io);
  logger.log(`API ouvindo em http://localhost:${config.port}/api`);
}

bootstrap();
