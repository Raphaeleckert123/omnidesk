import { ForbiddenException, BadRequestException, Body, Controller, Delete, Get, Header, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsIP, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { readFile } from 'node:fs/promises';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { Can, ClientIp, CurrentUser, Public, Roles } from '../common/decorators.js';
import { isSupervisor, type AuthUser } from '../common/types.js';
import { config } from '../config.js';
import { Channel, DepartmentMember } from '../entities/index.js';
import { isPromptName, isQueuePromptName, promptPath, PROMPTS, QUEUE_PROMPTS, queueSounds, removePrompt, savePrompt } from './prompts.js';
import { MAX_PROMPT_BYTES } from './wav.js';
import { VoiceQueuesService } from './queues.service.js';
import { InternalCallsService } from './internal-calls.service.js';
import { DeskPhoneService } from './desk-phone.service.js';
import { ExtensionsService, type DeskAction } from './extensions.service.js';
import { LineStatusService } from './line-status.service.js';
import { VoiceService } from './voice.service.js';
import { MONITOR_MODES, type MonitorMode } from './monitor.service.js';
import { CodeCallService } from './code-call.service.js';
import { VoiceReportsService } from './voice-reports.service.js';
import { VoiceReportScheduleService } from './report-schedule.service.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

async function wavFile(path: string) {
  const audio = await readFile(path).catch(() => {
    throw new NotFoundException('Áudio não enviado');
  });
  return new StreamableFile(audio, { type: 'audio/wav', disposition: 'inline', length: audio.length });
}

class StateDto {
  @IsIn(['available', 'paused', 'offline']) status: 'available' | 'paused' | 'offline';
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) reason?: string;
}

class DeviceDto {
  @IsIn(['web', 'desk']) device: 'web' | 'desk';
}

class OutboundNumberDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @IsUUID(undefined, { each: true }) userIds: string[];
  /** null = padrão. */
  @ValidateIf((o: OutboundNumberDto) => o.channelId !== null) @IsUUID() channelId: string | null;
  @IsOptional() @Matches(/^\+?\d{8,15}$/, { message: 'Número de saída inválido' }) number?: string | null;
}

class DeskActionDto {
  @IsIn(['accept', 'lock', 'unlock']) action: DeskAction;
  /** Endereço mostrado na tela quando o administrador decidiu. */
  @IsOptional() @IsIP(undefined, { message: 'Endereço inválido' }) ip?: string;
}

class SupervisorStateDto {
  @IsIn(['available', 'paused', 'offline']) status: 'available' | 'paused' | 'offline';
}

class MonitorDto {
  @IsIn(MONITOR_MODES) mode: MonitorMode;
}

class MoveDto {
  @IsUUID() queueId: string;
}

class CodeCallDto {
  @IsUUID() channelId: string;
  @IsInt() @Min(2) @Max(15) minutes: number;
}

class TransferDto {
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsUUID() queueId?: string;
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

class ReportScheduleDto {
  @IsBoolean() enabled: boolean;
  @IsIn(['daily', 'weekly', 'monthly']) frequency: 'daily' | 'weekly' | 'monthly';
  @IsInt() @Min(0) @Max(23) hour: number;
  @IsArray() @ArrayMaxSize(10) @IsEmail({}, { each: true }) recipients: string[];
  @ValidateIf((o: ReportScheduleDto) => o.channelId !== '') @IsUUID() channelId: string;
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
    private readonly queues: VoiceQueuesService,
    private readonly reportsService: VoiceReportsService,
    private readonly schedule: VoiceReportScheduleService,
    private readonly internal: InternalCallsService,
    private readonly codes: CodeCallService,
    private readonly audit: AuditService,
    private readonly desk: DeskPhoneService,
    private readonly lines: LineStatusService,
    private readonly ramais: ExtensionsService,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
  ) {}

  /** Diagnóstico das linhas de telefone: registro e resposta da operadora e a última ligação que não passou. */
  @Roles('admin')
  @Get('lines/status')
  lineStatus(@CurrentUser() user: AuthUser) {
    return this.lines.status(user.tenantId);
  }

  /** Ramais: número de saída de cada um e onde está o telefone de mesa. */
  @Roles('admin')
  @Get('numbers')
  numbers(@CurrentUser() user: AuthUser) {
    return this.ramais.list(user.tenantId);
  }

  @Roles('admin')
  @Put('numbers')
  setNumbers(@CurrentUser() user: AuthUser, @Body() dto: OutboundNumberDto) {
    return this.ramais.assign(user, dto.userIds, dto.channelId, dto.number ?? null);
  }

  /** Telefones de mesa que mudaram de endereço (aviso ao administrador). */
  @Roles('admin')
  @Get('devices/moved')
  movedDevices(@CurrentUser() user: AuthUser) {
    return this.ramais.moved(user.tenantId);
  }

  @Roles('admin')
  @Put('devices/:userId')
  deskAction(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: DeskActionDto) {
    return this.ramais.desk(user, userId, dto.action, dto.ip);
  }

  /** Dados para o telefone (softphone WebRTC) do painel: só do próprio usuário. */
  @Get('softphone')
  softphone(@CurrentUser() user: AuthUser) {
    return this.voice.softphone(user);
  }

  /** Telefone de mesa / ATA do próprio atendente. */
  @Get('device')
  device(@CurrentUser() user: AuthUser) {
    return this.desk.status(user);
  }

  @Post('device')
  createDevice(@CurrentUser() user: AuthUser) {
    return this.desk.create(user);
  }

  @Put('device')
  useDevice(@CurrentUser() user: AuthUser, @Body() dto: DeviceDto) {
    return this.desk.use(user, dto.device);
  }

  @Delete('device')
  removeDevice(@CurrentUser() user: AuthUser) {
    return this.desk.remove(user);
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

  /** Receber ligação com código de acesso: a próxima ligação da linha pula URA, IA e fila. */
  @Can('voice.code')
  @Get('code-call')
  codeStatus(@CurrentUser() user: AuthUser) {
    return this.codes.status(user);
  }

  @Can('voice.code')
  @Post('code-call')
  codeArm(@CurrentUser() user: AuthUser, @Body() dto: CodeCallDto, @ClientIp() ip: string) {
    return this.codes.arm(user, dto.channelId, dto.minutes, ip);
  }

  @Can('voice.code')
  @Delete('code-call/:channelId')
  codeCancel(@CurrentUser() user: AuthUser, @Param('channelId', ParseUUIDPipe) channelId: string, @ClientIp() ip: string) {
    return this.codes.disarm(user, channelId, ip);
  }

  @Can('voice.code')
  @Get('code-call/:id/audio')
  @Header('Cache-Control', 'no-store')
  async codeAudio(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    return new StreamableFile(await this.codes.audio(user, id, ip), { type: 'audio/wav' });
  }

  @Can('voice.code')
  @Delete('code-call/:id/audio')
  codeRemove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    return this.codes.remove(user, id, ip);
  }

  /** Monitoria: ouvir, sussurrar ao atendente ou entrar na ligação (o telefone do supervisor toca e atende). */
  @Can('voice.monitor')
  @Post('calls/:id/monitor')
  monitor(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MonitorDto, @ClientIp() ip: string) {
    return this.voice.monitor(user, id, dto.mode, ip);
  }

  @Can('voice.monitor')
  @Delete('monitor')
  stopMonitor(@CurrentUser() user: AuthUser) {
    return this.voice.stopMonitor(user);
  }

  @Can('voice.monitor')
  @Post('calls/:id/move')
  move(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MoveDto, @ClientIp() ip: string) {
    return this.voice.moveQueued(user, id, dto.queueId, ip);
  }

  /** Relatório de telefonia do período (datas AAAA-MM-DD no fuso da empresa). */
  @Roles('admin', 'supervisor')
  @Get('reports')
  reports(@CurrentUser() user: AuthUser, @Query('from') from: string, @Query('to') to: string) {
    return this.reportsService.build(user, String(from ?? ''), String(to ?? ''));
  }

  @Roles('admin', 'supervisor')
  @Can('reports.export')
  @Get('reports.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async reportsCsv(@CurrentUser() user: AuthUser, @Query('from') from: string, @Query('to') to: string, @Res({ passthrough: true }) res: Response) {
    const csv = await this.reportsService.csv(user, String(from ?? ''), String(to ?? ''));
    res.setHeader('Content-Disposition', `attachment; filename="telefonia-${String(from).replace(/[^0-9-]/g, '')}-a-${String(to).replace(/[^0-9-]/g, '')}.csv"`);
    return '\ufeff' + csv;
  }

  /** Envio automático do relatório por e-mail. */
  @Roles('admin')
  @Get('reports/schedule')
  reportSchedule(@CurrentUser() user: AuthUser) {
    return this.schedule.get(user.tenantId);
  }

  @Roles('admin')
  @Put('reports/schedule')
  saveReportSchedule(@CurrentUser() user: AuthUser, @Body() dto: ReportScheduleDto, @ClientIp() ip: string) {
    return this.schedule.save(user, dto, ip);
  }

  @Roles('admin')
  @Post('reports/schedule/send')
  sendReportNow(@CurrentUser() user: AuthUser, @ClientIp() ip: string) {
    return this.schedule.sendNow(user, ip);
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
  @Get('board')
  board(@CurrentUser() user: AuthUser) {
    if (!isSupervisor(user) && !user.permissions?.includes('voice.monitor')) throw new ForbiddenException('Sem permissão para esta ação');
    return this.voice.board(user.tenantId, true);
  }

  /** Retornos pedidos pelos clientes (pendentes e os últimos concluídos). */
  @Roles('admin', 'supervisor')
  @Get('callbacks')
  callbacks(@CurrentUser() user: AuthUser) {
    return this.voice.listCallbacks(user.tenantId);
  }

  @Roles('admin', 'supervisor')
  @Post('callbacks/:id/cancel')
  cancelCallback(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.voice.cancelCallback(user, id);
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

  @Roles('admin')
  @Get('queue-prompts')
  queuePrompts() {
    return QUEUE_PROMPTS;
  }

  /** Envia um áudio da URA: qualquer WAV (locutor, dublagem, aviso gravado pela equipe), convertido aqui. */
  @Roles('admin')
  @Post('channels/:id/prompts/:name')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PROMPT_BYTES, files: 1, fields: 2 } }))
  async uploadPrompt(
    @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string,
    @UploadedFile() file: { buffer: Buffer } | undefined, @ClientIp() ip: string,
  ) {
    const ch = await this.promptChannel(user, id, name);
    if (!file?.buffer) throw new BadRequestException('Envie o arquivo no campo "file"');
    const audio = await savePrompt(ch.id, name, file.buffer);
    const prompts = await this.markPrompt(ch, name, true);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.prompt', entity: 'channel', entityId: id, meta: { name, seconds: audio.seconds, source: audio.source }, ip });
    return { ok: true, prompts, seconds: audio.seconds };
  }

  @Roles('admin')
  @Delete('channels/:id/prompts/:name')
  async deletePrompt(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string, @ClientIp() ip: string) {
    const ch = await this.promptChannel(user, id, name);
    await removePrompt(ch.id, name);
    const prompts = await this.markPrompt(ch, name, false);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'voice.prompt_delete', entity: 'channel', entityId: id, meta: { name }, ip });
    return { ok: true, prompts };
  }

  /** Ouvir o áudio como ficou depois de convertido (é o que o cliente escuta). */
  @Roles('admin')
  @Get('channels/:id/prompts/:name')
  async listenPrompt(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string) {
    const ch = await this.promptChannel(user, id, name);
    return wavFile(promptPath(ch.id, name));
  }

  @Roles('admin')
  @Post('queues/:id/prompts/:name')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PROMPT_BYTES, files: 1, fields: 2 } }))
  uploadQueuePrompt(
    @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string,
    @UploadedFile() file: { buffer: Buffer } | undefined, @ClientIp() ip: string,
  ) {
    if (!isQueuePromptName(name)) throw new BadRequestException('Áudio desconhecido');
    if (!file?.buffer) throw new BadRequestException('Envie o arquivo no campo "file"');
    return this.queues.setPrompt(user, id, name, file.buffer, ip);
  }

  @Roles('admin')
  @Delete('queues/:id/prompts/:name')
  deleteQueuePrompt(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string, @ClientIp() ip: string) {
    if (!isQueuePromptName(name)) throw new BadRequestException('Áudio desconhecido');
    return this.queues.setPrompt(user, id, name, null, ip);
  }

  @Roles('admin')
  @Get('queues/:id/prompts/:name')
  async listenQueuePrompt(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('name') name: string) {
    if (!isQueuePromptName(name)) throw new BadRequestException('Áudio desconhecido');
    const q = await this.queues.owned(user.tenantId, id);
    return wavFile(promptPath(queueSounds(q.id), name));
  }

  private async promptChannel(user: AuthUser, id: string, name: string) {
    if (!isPromptName(name)) throw new BadRequestException('Áudio desconhecido');
    const ch = await this.channels.findOneBy({ id, tenantId: user.tenantId, type: 'voice' });
    if (!ch) throw new NotFoundException('Canal de voz não encontrado');
    return ch;
  }

  private async markPrompt(ch: Channel, name: string, present: boolean) {
    const prompts = { ...ch.settings.voice?.prompts };
    if (present) prompts[name] = new Date().toISOString();
    else delete prompts[name];
    ch.settings = { ...ch.settings, voice: { ...ch.settings.voice, prompts } };
    await this.channels.save(ch);
    return prompts;
  }
}
