import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { clientKey } from './ip.js';

/** Limite de requisições contado por IPv4 ou por faixa /64 de IPv6 (ver clientKey). */
@Injectable()
export class ClientThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>): Promise<string> {
    return clientKey(req.ip);
  }
}
