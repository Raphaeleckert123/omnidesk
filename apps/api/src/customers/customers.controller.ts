import { Body, ConflictException, Res, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import type { Response } from 'express';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { Can, CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { ConversationsService } from '../conversations/conversations.service.js';
import { MessagingService } from '../conversations/messaging.service.js';
import { Contact, Conversation, Customer, Tag } from '../entities/index.js';
import type { TagScope } from '../entities/tag.entity.js';
import { CustomersService } from './customers.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CustomerDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) document?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) phone?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsUUID('all', { each: true }) tagIds?: string[];
  @IsOptional() @IsBoolean() optOut?: boolean;
  @IsOptional() @IsObject() customFields?: Record<string, unknown>;
}

class FieldDefDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(60) label: string;
  @IsIn(['text', 'number', 'date', 'select']) type: 'text' | 'number' | 'date' | 'select';
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(60, { each: true }) options?: string[];
}

class MergeDto {
  @IsUUID() sourceId: string;
}

class ImportDto {
  @IsString() @MaxLength(3_000_000) csv: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsUUID('all', { each: true }) tagIds?: string[];
}

class TagDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(40) name: string;
  @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'Cor inválida' }) color: string;
  @IsIn(['conversation', 'customer']) scope: TagScope;
}

class UpdateTagDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(40) name?: string;
  @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'Cor inválida' }) color?: string;
}

class TagIdsDto {
  @IsArray() @ArrayMaxSize(30) @IsUUID('all', { each: true }) tagIds: string[];
}

class LinkDto {
  @ValidateIf((_, v) => v !== null) @IsUUID() customerId: string | null;
}

/** Cadastro de clientes: todos os usuários consultam e cadastram; excluir é só do administrador. */
@Controller('customers')
export class CustomersController {
  constructor(private readonly svc: CustomersService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('q') q?: string, @Query('tagId') tagId?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.svc.list(user, { q, tagId: tagId && /^[0-9a-f-]{36}$/i.test(tagId) ? tagId : undefined, limit: Number(limit), offset: Number(offset) });
  }

  @Can('customers.export')
  @Get('export')
  async export(@CurrentUser() user: AuthUser, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="clientes.csv"');
    res.send(await this.svc.exportCsv(user));
  }

  @Can('customers.merge')
  @Get('duplicates')
  duplicates(@CurrentUser() user: AuthUser) {
    return this.svc.duplicates(user);
  }

  @Get('fields')
  fields(@CurrentUser() user: AuthUser) {
    return this.svc.listFieldDefs(user.tenantId);
  }

  @Can('customers.fields')
  @Post('fields')
  createField(@CurrentUser() user: AuthUser, @Body() dto: FieldDefDto) {
    return this.svc.createFieldDef(user, dto);
  }

  @Can('customers.fields')
  @Delete('fields/:id')
  @HttpCode(204)
  removeField(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.removeFieldDef(user, id);
  }

  @Get(':id/timeline')
  timeline(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.timeline(user, id);
  }

  @Can('customers.merge')
  @Post(':id/merge')
  merge(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MergeDto) {
    return this.svc.merge(user, id, dto.sourceId);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(user, id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CustomerDto) {
    return this.svc.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CustomerDto) {
    return this.svc.update(user, id, dto);
  }

  @Can('customers.delete')
  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.remove(user, id);
  }

  @Can('customers.import')
  @Post('import')
  import(@CurrentUser() user: AuthUser, @Body() dto: ImportDto) {
    return this.svc.importCsv(user, dto.csv, dto.tagIds);
  }
}

/** Etiquetas de atendimento e de cliente. */
@Controller('tags')
export class TagsController {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(Tag) private readonly tags: Repository<Tag>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
  ) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.tags.find({ where: { tenantId: user.tenantId }, order: { scope: 'ASC', name: 'ASC' } });
  }

  @Can('tags.manage')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: TagDto) {
    if (await this.tags.existsBy({ tenantId: user.tenantId, scope: dto.scope, name: dto.name })) throw new ConflictException('Já existe uma etiqueta com este nome');
    if ((await this.tags.countBy({ tenantId: user.tenantId })) >= 300) throw new ConflictException('Limite de 300 etiquetas');
    const tag = await this.tags.save(this.tags.create({ ...dto, color: dto.color.toLowerCase(), tenantId: user.tenantId }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'tag.create', entity: 'tag', entityId: tag.id, meta: { name: tag.name, scope: tag.scope } });
    return tag;
  }

  @Can('tags.manage')
  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTagDto) {
    const tag = await this.tags.findOneBy({ id, tenantId: user.tenantId });
    if (!tag) throw new NotFoundException('Etiqueta não encontrada');
    if (dto.name && dto.name !== tag.name && (await this.tags.existsBy({ tenantId: user.tenantId, scope: tag.scope, name: dto.name }))) {
      throw new ConflictException('Já existe uma etiqueta com este nome');
    }
    await this.tags.update(id, { ...dto, ...(dto.color ? { color: dto.color.toLowerCase() } : {}) });
    return this.tags.findOneBy({ id });
  }

  @Can('tags.manage')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const tag = await this.tags.findOneBy({ id, tenantId: user.tenantId });
    if (!tag) throw new NotFoundException('Etiqueta não encontrada');
    // Tira a etiqueta de onde estava aplicada.
    const table = tag.scope === 'customer' ? 'customers' : 'conversations';
    await (tag.scope === 'customer' ? this.customers : this.conversations).query(
      `UPDATE ${table} SET "tagIds" = array_remove("tagIds", $1) WHERE "tenantId" = $2 AND $1 = ANY("tagIds")`, [id, user.tenantId]);
    await this.tags.delete(id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'tag.delete', entity: 'tag', entityId: id, meta: { name: tag.name } });
  }
}

/** Cliente e etiquetas dentro de um atendimento. */
@Controller('conversations')
export class ConversationCustomerController {
  constructor(
    private readonly svc: CustomersService,
    private readonly conversations: ConversationsService,
    private readonly messaging: MessagingService,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
  ) {}

  @Put(':id/tags')
  async tags(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TagIdsDto) {
    const conv = await this.conversations.findAccessible(user, id);
    await this.svc.setConversationTags(user, conv, dto.tagIds);
    await this.messaging.emitConversation(conv.id);
    return this.messaging.view(conv.id);
  }

  /** Vincula o contato da conversa a um cliente cadastrado (ou desvincula com null). */
  @Put(':id/customer')
  async link(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LinkDto) {
    const conv = await this.conversations.findAccessible(user, id);
    await this.svc.linkConversation(user, conv, dto.customerId);
    await this.messaging.emitConversation(conv.id);
    return this.messaging.view(conv.id);
  }

  /** Cadastra o cliente a partir do atendimento e já vincula. */
  @Post(':id/customer')
  async createAndLink(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CustomerDto) {
    const conv = await this.conversations.findAccessible(user, id);
    const contact = await this.contacts.findOneByOrFail({ id: conv.contactId });
    const c = await this.svc.create(user, {
      ...dto, name: dto.name ?? contact.name,
      phone: dto.phone !== undefined ? dto.phone : (contact.phone ?? (contact.channelType === 'whatsapp' ? contact.externalId : null)),
    });
    await this.svc.linkConversation(user, conv, c.id);
    await this.messaging.emitConversation(conv.id);
    return this.messaging.view(conv.id);
  }
}
