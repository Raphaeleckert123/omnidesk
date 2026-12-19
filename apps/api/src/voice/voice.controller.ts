import { BadRequestException, Body, Controller, Get, Header, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Public, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel, DepartmentMember } from '../entities/index.js';
import { assertTelephonyWav, isPromptName, MAX_PROMPT_BYTES, PROMPTS } from './prompts.js';
import { InternalCallsService } from './internal-calls.service.js';
import { VoiceService } from './voice.service.js';
import { VoiceReportsService } from './voice-reports.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class StateDto {
  @IsIn(['available', 'paused', 'offline']) status: 'available' | 'paused' | 'offline';
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) reason?: string;
}

class SupervisorStateDto {
  @IsIn(['paused', 'offline']) status: 'paused' | 'offline';
}

class TransferDto {
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsUUID() userId?: string;
}

class HoldDto {
  @IsBoolean() on: boolean;
}

class OutboundDto {
  @IsOptional() @IsUUID() conversationId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(30) number?: string;
  @IsOptional() @IsUUID() channelId?: string;
}

class SkillDto {
  @IsUUID() userId: string;
  @IsInt() @Min(1) @Max(10) skill: number;
}

/** Interfone no navegador (página /interfone/CHAVE do painel): quem toca não tem login, como no webchat. */
@Public()
@Controller('public/interfone')
export class IntercomController {
  constructor(private readonly voice: VoiceService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get(':key')
  get(@Param('key') key: string) {
    return this.voice.intercom(key);
  }
}

/** PABX virtual: telefone do atendente, controle da chamada, painel ao vivo e áudios da URA. */
@Controller('voice')
@Roles('admin', 'supervisor', 'agent')
export class VoiceController {
  constructor(
    private readonly voice: VoiceService,
    private readonly reportsService: VoiceReportsService,
    private readonly internal: InternalCallsService,
    private readonly audit: AuditService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
  ) {}

  /** Dados para o telefone (softphone WebRTC) do painel: só do próprio usuário. */
  @Get('softphone')
  softphone(@CurrentUser() user: AuthUser) {
    return this.voice.softphone(user);
  }

  @Get('extensions')
  extensions(@CurrentUser() user: AuthUser) {
    return this.voice.extensions(user);
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.voice.myState(user);
  }

  @Put('me/state')
  setState(@CurrentUser() user: AuthUser, @Body() dto: StateDto) {
    return this.voice.setMyState(user, dto.status, dto.reason);
  }

  @Post('calls/:id/hangup')
  hangup(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.voice.hangup(user, id);
  }

  @Post('calls/:id/hold')
  hold(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: HoldDto) {
    return this.voice.hold(user, id, dto.on);
  }

  @Post('calls/:id/transfer')
  transfer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TransferDto) {
    return this.voice.transfer(user, id, dto);
  }

  /** Clicar para ligar: toca o ramal do atendente e, quando ele atende, liga para o cliente. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('calls/outbound')
  outbound(@CurrentUser() user: AuthUser, @Body() dto: OutboundDto) {
    if (!dto.conversationId && !dto.number) throw new BadRequestException('Informe a conversa ou o número');
    return this.voice.dial(user, dto);
  }

  /** Relatório de telefonia do período (datas AAAA-MM-DD no fuso da empresa). */
  @Roles('admin', 'supervisor')
  @Get('reports')
  reports(@CurrentUser() user: AuthUser, @Query('from') from: string, @Query('to') to: string) {
    return this.reportsService.build(user, String(from ?? ''), String(to ?? ''));
  }

  @Roles('admin', 'supervisor')
  @Get('reports.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async reportsCsv(@CurrentUser() user: AuthUser, @Query('from') from: string, @Query('to') to: string, @Res({ passthrough: true }) res: Response) {
    const csv = await this.reportsService.csv(user, String(from ?? ''), String(to ?? ''));
    res.setHeader('Content-Disposition', `attachment; filename="telefonia-${String(from).replace(/[^0-9-]/g, '')}-a-${String(to).replace(/[^0-9-]/g, '')}.csv"`);
    return '\ufeff' + csv;
  }

  /** Histórico de chamadas (supervisor vê todas; atendente, as suas). */
  @Get('calls')
  calls(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.voice.history(user, Number(limit) || 100);
  }

  /** Ligações entre ramais, com gravação (supervisor vê todas; atendente, as suas). */
  @Get('internal-calls')
  internalCalls(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.internal.history(user, Number(limit) || 100);
  }

  /** Painel ao vivo: atendentes, filas, chamadas em curso e indicadores do dia. */
  @Roles('admin', 'supervisor')
  @Get('board')
  board(@CurrentUser() user: AuthUser) {
    return this.voice.board(user.tenantId, true);
  }

  @Roles('admin', 'supervisor')
  @Put('agents/:userId/state')
  agentState(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: SupervisorStateDto) {
    return this.voice.setAgentBySupervisor(user, userId, dto.status);
  }

  /** Habilidade de cada atendente na fila do setor (1 a 10). */
  @Roles('admin')
  @Put('departments/:id/skills')
  async skills(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SkillDto, @ClientIp() ip: string) {
    const res = await this.members.update({ tenantId: user.tenantId, departmentId: id, userId: dto.userId }, { voiceSkill: dto.skill });
    if (!res.affected) throw new NotFoundException('O atendente não pertence a este setor');
    this.voice.invalidateSkills(user.tenantId);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.skill', entity: 'department', entityId: id, meta: { ...dto }, ip });
    return { ok: true };
  }

  @Roles('admin')
  @Get('prompts')
  prompts() {
    return PROMPTS;
  }

  /** Envia um áudio da URA (WAV 8 kHz mono 16 bits). */
  @Roles('admin')
  @Post('channels/:id/prompts/:name')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PROMPT_BYTES } }))
  async uploadPrompt(
    @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string,
    @UploadedFile() file: { buffer: Buffer } | undefined, @ClientIp() ip: string,
  ) {
    if (!isPromptName(name)) throw new BadRequestException('Áudio desconhecido');
    const ch = await this.channels.findOneBy({ id, tenantId: user.tenantId, type: 'voice' });
    if (!ch) throw new NotFoundException('Canal de voz não encontrado');
    if (!file?.buffer) throw new BadRequestException('Envie o arquivo no campo "file"');
    assertTelephonyWav(file.buffer);
    const dir = join(config.voice.soundsDir, ch.id);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    await writeFile(tmp, file.buffer, { mode: 0o640 });
    await rename(tmp, join(dir, `${name}.wav`));
    ch.settings = { ...ch.settings, voice: { ...ch.settings.voice, prompts: { ...ch.settings.voice?.prompts, [name]: new Date().toISOString() } } };
    await this.channels.save(ch);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.prompt', entity: 'channel', entityId: id, meta: { name, size: file.buffer.length }, ip });
    return { ok: true, prompts: ch.settings.voice?.prompts };
  }
}
