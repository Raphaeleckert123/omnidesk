import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { In, LessThan, Repository } from 'typeorm';
import { ApiScope, CurrentUser, Public } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { toView, withViewJoins } from '../conversations/conversation-view.js';
import { TransferDto } from '../conversations/conversations.dto.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { CustomerDto } from '../customers/customers.controller.js';
import { CustomersService } from '../customers/customers.service.js';
import { Conversation, Department, DepartmentMember, Message, User } from '../entities/index.js';
import { openApiDocument } from './openapi.js';
import { publicConversation, publicMessage } from './public-view.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const toInt = ({ value }: { value: unknown }) => (value === undefined || value === '' ? undefined : Number(value));

class ListQuery {
  @IsOptional() @IsIn(['bot', 'queued', 'open', 'closed']) status?: string;
  /** Só atendimentos com movimento a partir desta data (ISO 8601). */
  @IsOptional() @IsISO8601() updatedSince?: string;
  @IsOptional() @IsUUID() contactId?: string;
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @Transform(toInt) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Transform(toInt) @IsInt() @Min(0) @Max(100_000) offset?: number;
}

class MessagesQuery {
  @IsOptional() @IsISO8601() before?: string;
  @IsOptional() @Transform(toInt) @IsInt() @Min(1) @Max(200) limit?: number;
}

class SendDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) text: string;
  /** Nota interna (só a equipe vê). */
  @IsOptional() @IsBoolean() internal?: boolean;
}

class CustomerQuery {
  /** Nome, documento (CPF/CNPJ) ou telefone. */
  @IsOptional() @IsString() @MaxLength(120) q?: string;
  @IsOptional() @Transform(toInt) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @Transform(toInt) @IsInt() @Min(0) offset?: number;
}

/**
 * API pública v1 para integrações (CRM, ERP, BI). Autenticação por chave de API com permissões;
 * a documentação OpenAPI fica em /api/v1/openapi.json.
 */
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@Controller('v1')
export class PublicApiController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly messaging: MessagingService,
    private readonly customers: CustomersService,
    @InjectRepository(Conversation) private readonly convRepo: Repository<Conversation>,
    @InjectRepository(Message) private readonly msgRepo: Repository<Message>,
  ) {}

  @Public()
  @Get('openapi.json')
  openapi() {
    return openApiDocument();
  }

  // ---------------- Atendimentos ----------------

  @ApiScope('conversations:read')
  @Get('conversations')
  async list(@CurrentUser() user: AuthUser, @Query() q: ListQuery) {
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;
    const qb = withViewJoins(this.convRepo.createQueryBuilder('c')).where('c.tenantId = :tid', { tid: user.tenantId });
    if (q.status) qb.andWhere('c.status = :st', { st: q.status });
    if (q.updatedSince) qb.andWhere('c.lastMessageAt >= :since', { since: new Date(q.updatedSince) });
    if (q.contactId) qb.andWhere('c.contactId = :ct', { ct: q.contactId });
    if (q.customerId) qb.andWhere('ct.customerId = :cu', { cu: q.customerId });
    const total = await qb.clone().getCount();
    const rows = await qb.orderBy('c.lastMessageAt', 'DESC').addOrderBy('c.id', 'ASC').offset(offset).limit(limit).getRawMany();
    return { total, limit, offset, items: rows.map((r) => publicConversation(toView(r))) };
  }

  @ApiScope('conversations:read')
  @Get('conversations/:id')
  async get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return publicConversation((await this.conversations.get(user, id))!);
  }

  @ApiScope('conversations:read')
  @Get('conversations/:id/messages')
  async messages(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: MessagesQuery) {
    const conv = await this.conversations.findAccessible(user, id);
    const rows = await this.msgRepo.find({
      where: { conversationId: conv.id, tenantId: user.tenantId, internal: false, ...(q.before ? { createdAt: LessThan(new Date(q.before)) } : {}) },
      order: { createdAt: 'DESC' }, take: q.limit ?? 100,
    });
    return { items: (await this.messaging.present(rows.reverse(), true)).map(publicMessage) };
  }

  @ApiScope('conversations:write')
  @Post('conversations/:id/messages')
  async send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SendDto) {
    const view = await this.conversations.sendFromIntegration(user, id, dto.text, dto.internal ?? false);
    return dto.internal ? { id: view.id, internal: true, createdAt: view.createdAt } : publicMessage(view);
  }

  @ApiScope('conversations:write')
  @Post('conversations/:id/close')
  @HttpCode(200)
  async close(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return publicConversation((await this.conversations.close(user, id))!);
  }

  @ApiScope('conversations:write')
  @Post('conversations/:id/transfer')
  @HttpCode(200)
  async transfer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TransferDto) {
    await this.conversations.transfer(user, id, dto);
    return publicConversation((await this.messaging.view(id))!);
  }

  // ---------------- Clientes ----------------

  @ApiScope('customers:read')
  @Get('customers')
  listCustomers(@CurrentUser() user: AuthUser, @Query() q: CustomerQuery) {
    return this.customers.list(user, q);
  }

  @ApiScope('customers:read')
  @Get('customers/:id')
  getCustomer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(user, id);
  }

  @ApiScope('customers:write')
  @Post('customers')
  createCustomer(@CurrentUser() user: AuthUser, @Body() dto: CustomerDto) {
    return this.customers.create(user, dto);
  }

  @ApiScope('customers:write')
  @Patch('customers/:id')
  updateCustomer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CustomerDto) {
    return this.customers.update(user, id, dto);
  }

  // ---------------- Equipe ----------------

  @ApiScope('conversations:read')
  @Get('departments')
  async departments(@CurrentUser() user: AuthUser) {
    const depts = await this.convRepo.manager.find(Department, { where: { tenantId: user.tenantId }, order: { position: 'ASC', name: 'ASC' } });
    const members = depts.length ? await this.convRepo.manager.findBy(DepartmentMember, { departmentId: In(depts.map((d) => d.id)) }) : [];
    return depts.map((d) => ({ id: d.id, name: d.name, agentIds: members.filter((m) => m.departmentId === d.id).map((m) => m.userId) }));
  }

  @ApiScope('conversations:read')
  @Get('agents')
  async agents(@CurrentUser() user: AuthUser) {
    const users = await this.convRepo.manager.find(User, { where: { tenantId: user.tenantId }, order: { name: 'ASC' } });
    return users.map((u) => ({ id: u.id, name: u.name, role: u.role, active: u.active }));
  }
}
