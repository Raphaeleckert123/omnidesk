import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MAX_MEDIA_BYTES } from '../media/media.service.js';
import { CurrentUser } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { AttachmentDto, HistoryListQuery, HistoryMessagesQuery, HistorySearchQuery, ListConversationsQuery, OutboundDto, PriorityDto, SendMessageDto, TemplateDto, TransferDto, UpdateContactDto } from './conversations.dto.js';
import { ConversationsService } from './conversations.service.js';
import { HistoryService } from './history.service.js';

@Controller('conversations')
export class ConversationsController {
  constructor(private readonly svc: ConversationsService, private readonly past: HistoryService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() q: ListConversationsQuery) {
    return this.svc.list(user, q);
  }

  /** Inicia conversa ativa no WhatsApp (com template). */
  @Post('outbound')
  outbound(@CurrentUser() user: AuthUser, @Body() dto: OutboundDto) {
    return this.svc.startOutbound(user, dto);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(user, id);
  }

  @Get(':id/messages')
  messages(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('before') before?: string) {
    return this.svc.listMessages(user, id, before);
  }

  @Get(':id/history')
  history(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: HistoryListQuery) {
    return this.past.list(user, id, q.before);
  }

  /** Procura um texto em todas as conversas deste cliente. */
  @Get(':id/history/search')
  searchHistory(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() q: HistorySearchQuery) {
    return this.past.search(user, id, q);
  }

  /** Mensagens (e gravações) de um atendimento anterior deste cliente. */
  @Get(':id/history/:otherId/messages')
  readHistory(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('otherId', ParseUUIDPipe) otherId: string, @Query() q: HistoryMessagesQuery) {
    return this.past.read(user, id, otherId, q);
  }

  @Post(':id/messages')
  send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SendMessageDto) {
    return this.svc.sendMessage(user, id, dto.body, dto.internal);
  }

  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_MEDIA_BYTES, files: 1, fields: 5 } }))
  attach(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: { buffer: Buffer; mimetype: string; originalname: string } | undefined,
    @Body() dto: AttachmentDto,
  ) {
    if (!file) throw new BadRequestException('Envie o arquivo no campo "file"');
    return this.svc.sendAttachment(user, id, file, dto.caption ?? '', dto.internal === 'true');
  }

  @Post(':id/template')
  template(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TemplateDto) {
    return this.svc.sendTemplate(user, id, dto);
  }

  @Post(':id/accept')
  accept(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.accept(user, id);
  }

  @Post(':id/transfer')
  transfer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TransferDto) {
    return this.svc.transfer(user, id, dto);
  }

  @Patch(':id/priority')
  priority(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PriorityDto) {
    return this.svc.setPriority(user, id, dto.priority);
  }

  @Post(':id/reopen')
  reopen(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.reopen(user, id);
  }

  @Get(':id/events')
  events(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.listEvents(user, id);
  }

  @Post(':id/close')
  close(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.close(user, id);
  }

  @Patch(':id/contact')
  updateContact(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateContactDto) {
    return this.svc.updateContact(user, id, dto);
  }
}
