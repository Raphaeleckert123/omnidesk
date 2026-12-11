import 'reflect-metadata';
import { config } from './config.js';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { join } from 'node:path';
import { AppModule } from './app.module.js';
import { RedisIoAdapter } from './realtime/redis-io.adapter.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, bodyParser: true });
  const logger = new Logger('Bootstrap');

  // Confia apenas em proxies da rede local (Next.js, Nginx, balanceador) para obter o IP real do cliente.
  app.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback, uniquelocal');
  app.disable('x-powered-by');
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
        },
      },
    }),
  );
  app.use(cookieParser());

  // CORS: API pública do webchat aceita qualquer site; o restante só as origens do painel.
  app.enableCors((req: { url?: string }, cb: (err: Error | null, opts: object) => void) => {
    if (req.url?.startsWith('/api/public/')) return cb(null, { origin: true, credentials: false });
    cb(null, { origin: config.corsOrigins, credentials: true });
  });

  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useStaticAssets(join(process.cwd(), 'public'), { index: false, maxAge: config.isProd ? '1h' : 0 });
  app.enableShutdownHooks();

  const io = new RedisIoAdapter(app, config.redisUrl);
  await io.connect();
  app.useWebSocketAdapter(io);

  await app.listen(config.port, '0.0.0.0');
  logger.log(`API ouvindo em http://localhost:${config.port}/api`);
}

bootstrap();
