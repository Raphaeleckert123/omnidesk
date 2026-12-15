import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Public } from './common/decorators.js';
import { RedisService } from './common/redis.service.js';

/** Usado pelo Docker e pelo monitoramento. Não revela detalhes: só diz se está tudo ok. */
@Public()
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly redis: RedisService) {}

  @Get()
  async check() {
    try {
      await Promise.all([this.ds.query('SELECT 1'), this.redis.client.ping()]);
    } catch {
      throw new ServiceUnavailableException({ status: 'erro' });
    }
    return { status: 'ok' };
  }
}
