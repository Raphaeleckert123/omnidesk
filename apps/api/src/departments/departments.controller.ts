import { Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { RoutingService } from '../conversations/routing.service.js';
import { VoiceQueuesService } from '../voice/queues.service.js';
import { Conversation, Department, DepartmentMember } from '../entities/index.js';
import type { Distribution } from '../entities/department.entity.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const DISTRIBUTIONS = ['round_robin', 'least_busy', 'manual'] as const;

class CreateDepartmentDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsIn(DISTRIBUTIONS) distribution?: Distribution;
  @IsOptional() @IsInt() @Min(0) position?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100000) slaFirstResponseMin?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(100000) slaResolutionMin?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(100000) stalledMin?: number | null;
}

class UpdateDepartmentDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsIn(DISTRIBUTIONS) distribution?: Distribution;
  @IsOptional() @IsInt() @Min(0) position?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100000) slaFirstResponseMin?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(100000) slaResolutionMin?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(100000) stalledMin?: number | null;
}

@Controller('departments')
export class DepartmentsController {
  constructor(
    private readonly audit: AuditService,
    private readonly routing: RoutingService,
    private readonly voiceQueues: VoiceQueuesService,
    @InjectRepository(Department) private readonly repo: Repository<Department>,
    @InjectRepository(DepartmentMember) private readonly members: Repository<DepartmentMember>,
    @InjectRepository(Conversation) private readonly conversations: Repository<Conversation>,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const [depts, members] = await Promise.all([
      this.repo.find({ where: { tenantId: user.tenantId }, order: { position: 'ASC', name: 'ASC' } }),
      this.members.findBy({ tenantId: user.tenantId }),
    ]);
    return depts.map((d) => {
      const mine = members.filter((m) => m.departmentId === d.id);
      // voiceSkills: habilidade de cada membro na fila de telefone (1 a 10; maior recebe primeiro).
      return { ...d, memberIds: mine.map((m) => m.userId), voiceSkills: Object.fromEntries(mine.map((m) => [m.userId, m.voiceSkill])) };
    });
  }

  @Roles('admin')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateDepartmentDto, @ClientIp() ip: string) {
    const d = await this.repo.save(this.repo.create({ ...dto, tenantId: user.tenantId }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'department.create', entity: 'department', entityId: d.id, ip });
    return d;
  }

  @Roles('admin')
  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDepartmentDto, @ClientIp() ip: string) {
    const d = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!d) throw new NotFoundException('Setor não encontrado');
    await this.repo.update(id, dto);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'department.update', entity: 'department', entityId: id, meta: { ...dto }, ip });
    if (dto.distribution && dto.distribution !== 'manual') await this.routing.routeDepartment(user.tenantId, id);
    return this.repo.findOneBy({ id });
  }

  @Roles('admin')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    const d = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!d) throw new NotFoundException('Setor não encontrado');
    const active = await this.conversations.countBy({ tenantId: user.tenantId, departmentId: id, status: In(['bot', 'queued', 'open']) });
    if (active > 0) throw new ConflictException('Há atendimentos em andamento neste setor. Transfira-os antes de excluir.');
    await this.members.delete({ departmentId: id });
    await this.voiceQueues.removeDepartment(user.tenantId, id);
    await this.repo.delete(id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'department.delete', entity: 'department', entityId: id, meta: { name: d.name }, ip });
  }
}
