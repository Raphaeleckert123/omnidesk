import {
  HttpException, HttpStatus, Body, CanActivate, Controller, ExecutionContext, Get, Injectable, NotFoundException, Param, Post, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { In, Not, Repository } from 'typeorm';
import { Public } from '../common/decorators.js';
import type { VisitorAuth } from '../common/types.js';
import { toVisitorMessage } from '../conversations/channel-dispatcher.service.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { TenantStatusService } from '../common/tenant-status.service.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { Channel, Contact, Conversation, Message } from '../entities/index.js';
import { VisitorTokenService } from './visitor-token.service.js';
import { RedisService } from '../common/redis.service.js';
import { config } from '../config.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class StartSessionDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name: string;
  @IsOptional() @Transform(trim) @IsEmail() @MaxLength(200) email?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(30) phone?: string;
}

class VisitorMessageDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) body: string;
}

@Injectable()
class VisitorGuard implements CanActivate {
  constructor(private readonly tokens: VisitorTokenService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const h: string | undefined = req.headers.authorization;
    try {
      req.visitor = await this.tokens.verify(h?.startsWith('Bearer ') ? h.slice(7) : undefined);
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}

/** API pública usada pelo widget de webchat instalado no site do cliente. */
@Public()
@Controller('public/webchat')
export class WebchatController {
  constructor(
    private readonly tokens: VisitorTokenService,
    private readonly redis: RedisService,
    private readonly conversations: ConversationsService,
    private readonly messaging: MessagingService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @InjectRepository(Conversation) private readonly convRepo: Repository<Conversation>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    private readonly tenantStatus: TenantStatusService,
  ) {}

  @Get(':key/config')
  async config(@Param('key') key: string) {
    const ch = await this.findChannel(key);
    return { name: ch.name, color: ch.settings?.color ?? '#2563eb' };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':key/session')
  async start(@Param('key') key: string, @Body() dto: StartSessionDto) {
    const ch = await this.findChannel(key);
    const contact = await this.contacts.save(this.contacts.create({
      tenantId: ch.tenantId, channelType: 'webchat', externalId: randomUUID(),
      name: dto.name, email: dto.email ?? null, phone: dto.phone ?? null,
    }));
    const token = await this.tokens.sign({ contactId: contact.id, tenantId: ch.tenantId, channelId: ch.id });
    return { token, contact: { name: contact.name } };
  }

  @UseGuards(VisitorGuard)
  @Get('messages')
  async history(@Req() req: { visitor: VisitorAuth }) {
    const v = req.visitor;
    const conv = await this.convRepo.findOne({
      where: { tenantId: v.tenantId, contactId: v.contactId, channelId: v.channelId },
      order: { createdAt: 'DESC' },
    });
    if (!conv) return { status: null, messages: [] };
    const msgs = await this.messages.find({
      where: { conversationId: conv.id, internal: false, senderType: Not(In(['system'])) },
      order: { createdAt: 'ASC' },
      take: 200,
    });
    const views = await this.messaging.present(msgs, true);
    return { status: conv.status, messages: views.map((m) => toVisitorMessage(m, m.media)) };
  }

  @UseGuards(VisitorGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('messages')
  async send(@Req() req: { visitor: VisitorAuth }, @Body() dto: VisitorMessageDto) {
    const v = req.visitor;
    // Limite por visitante (não só por IP): trocar de IP não permite inundar a fila de atendimento.
    if ((await this.redis.hit(`wc:msg:${v.contactId}`, 60)) > config.visitorMessagesPerMinute) {
      throw new HttpException('Muitas mensagens em pouco tempo. Aguarde um instante.', HttpStatus.TOO_MANY_REQUESTS);
    }
    await this.assertOpen(v.tenantId);
    const channel = await this.channels.findOneByOrFail({ id: v.channelId, tenantId: v.tenantId });
    const contact = await this.contacts.findOneByOrFail({ id: v.contactId, tenantId: v.tenantId });
    const msg = await this.conversations.handleInbound({ channel, contact, body: dto.body });
    if (!msg) throw new HttpException('No momento não é possível abrir um novo atendimento. Tente novamente em alguns minutos.', HttpStatus.TOO_MANY_REQUESTS);
    return toVisitorMessage(msg, null);
  }

  private async findChannel(key: string) {
    const ch = await this.channels.findOneBy({ publicKey: key, type: 'webchat', active: true });
    if (!ch) throw new NotFoundException('Canal não encontrado');
    await this.assertOpen(ch.tenantId);
    return ch;
  }

  /** Empresa suspensa: o widget mostra que o atendimento está indisponível. */
  private async assertOpen(tenantId: string) {
    if (await this.tenantStatus.isSuspended(tenantId)) {
      throw new HttpException('Atendimento indisponível no momento.', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }
}

export { VisitorGuard };
