import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { IsBoolean, IsString, MaxLength } from 'class-validator';
import { config } from '../config.js';
import { CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { WhatsAppCallsService } from './whatsapp-calls.service.js';

class AnswerDto { @IsString() @MaxLength(20_000) sdp: string; }
class CallingDto { @IsBoolean() enabled: boolean; }

/** Ligações do WhatsApp: o atendente atende pelo navegador (WebRTC) e a API só faz a sinalização com a Meta. */
@Controller('whatsapp-calls')
export class WhatsAppCallsController {
  constructor(private readonly svc: WhatsAppCallsService) {}

  /** Servidores STUN/TURN que o navegador usa na chamada (os mesmos do telefone). */
  @Get('ice-servers')
  iceServers() { return config.voice.iceServers; }

  @Get('active')
  active(@CurrentUser() user: AuthUser) { return this.svc.active(user); }

  @Post(':id/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AnswerDto) { return this.svc.accept(user, id, dto.sdp); }

  @Post(':id/reject')
  @HttpCode(200)
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.reject(user, id); }

  @Post(':id/terminate')
  @HttpCode(200)
  terminate(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) { return this.svc.terminate(user, id); }

  @Roles('admin')
  @Get('channels/:channelId/calling')
  status(@CurrentUser() user: AuthUser, @Param('channelId', ParseUUIDPipe) channelId: string) { return this.svc.callingStatus(user, channelId); }

  @Roles('admin')
  @Put('channels/:channelId/calling')
  setCalling(@CurrentUser() user: AuthUser, @Param('channelId', ParseUUIDPipe) channelId: string, @Body() dto: CallingDto) { return this.svc.setCalling(user, channelId, dto.enabled); }
}
