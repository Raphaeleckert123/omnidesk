import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { VisitorAuth } from '../common/types.js';
import { config } from '../config.js';
import { Channel } from '../entities/index.js';

/** Tokens do visitante do webchat: assinados com segredo próprio, separado do token dos atendentes. */
@Injectable()
export class VisitorTokenService {
  constructor(private readonly jwt: JwtService, @InjectRepository(Channel) private readonly channels: Repository<Channel>) {}

  sign(v: VisitorAuth) {
    return this.jwt.signAsync(
      { sub: v.contactId, tid: v.tenantId, cid: v.channelId, typ: 'visitor' },
      { secret: config.webchatJwtSecret, expiresIn: '30d' },
    );
  }

  async verify(token: unknown): Promise<VisitorAuth> {
    if (typeof token !== 'string' || token.length > 2000) throw new Error('token ausente');
    const p = await this.jwt.verifyAsync(token, { secret: config.webchatJwtSecret });
    if (p.typ !== 'visitor') throw new Error('token inválido');
    const active = await this.channels.existsBy({ id: p.cid, tenantId: p.tid, active: true });
    if (!active) throw new Error('canal inativo');
    return { contactId: p.sub, tenantId: p.tid, channelId: p.cid };
  }
}
