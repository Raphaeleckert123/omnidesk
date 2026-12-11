import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Transform } from 'class-transformer';
import { IsArray, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { ClientIp, CurrentUser, Roles } from '../common/decorators.js';
import type { AuthUser } from '../common/types.js';
import { Channel, Department, Flow } from '../entities/index.js';
import type { FlowEdge, FlowGraph, FlowNode } from '../entities/flow.entity.js';
import { validateFlow } from './flow-validation.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class GraphDto {
  @IsArray() nodes: FlowNode[];
  @IsArray() edges: FlowEdge[];
}

class CreateFlowDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name: string;
}

class UpdateFlowDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsObject() draft?: GraphDto;
}

/** Remove campos desconhecidos dos blocos e ligações (o grafo é salvo como JSON). */
function sanitize(graph: GraphDto): FlowGraph {
  const json = JSON.stringify(graph);
  if (json.length > 500_000) throw new BadRequestException('Fluxo grande demais');
  const nodes = (graph.nodes ?? []).map((n) => ({
    id: String(n.id).slice(0, 64),
    type: n.type,
    position: { x: Number(n.position?.x) || 0, y: Number(n.position?.y) || 0 },
    data: typeof n.data === 'object' && n.data ? n.data : {},
  }));
  const edges = (graph.edges ?? []).map((e) => ({
    id: String(e.id).slice(0, 128),
    source: String(e.source),
    sourceHandle: e.sourceHandle ? String(e.sourceHandle) : 'next',
    target: String(e.target),
  }));
  return { nodes, edges };
}

/** Fluxo inicial de exemplo: boas-vindas, menu de setores e atendimento fora do horário. */
function starterGraph(departments: Department[]): FlowGraph {
  const opts = departments.slice(0, 5).map((d) => ({ id: randomUUID().slice(0, 8), label: d.name, departmentId: d.id }));
  const nodes: FlowNode[] = [
    { id: 'start', type: 'start', position: { x: 0, y: 160 }, data: {} },
    { id: 'hours', type: 'condition', position: { x: 220, y: 140 }, data: { title: 'Horário de atendimento', mode: 'business_hours' } },
    { id: 'closed', type: 'end', position: { x: 520, y: 420 }, data: { title: 'Fora do horário', text: 'Olá! No momento estamos fora do horário de atendimento. Deixe sua mensagem que retornaremos assim que possível.' } },
    { id: 'welcome', type: 'message', position: { x: 520, y: 40 }, data: { title: 'Boas-vindas', text: 'Olá, {{contact.name}}! Seja bem-vindo(a). Seu protocolo é {{protocol}}.' } },
    { id: 'menu', type: 'menu', position: { x: 820, y: 40 }, data: { title: 'Menu principal', text: 'Como podemos ajudar? Digite o número da opção:', options: opts.map(({ id, label }) => ({ id, label })), invalidText: 'Opção inválida.', maxRetries: 3 } },
  ];
  const edges: FlowEdge[] = [
    { id: 'e1', source: 'start', sourceHandle: 'next', target: 'hours' },
    { id: 'e2', source: 'hours', sourceHandle: 'open', target: 'welcome' },
    { id: 'e3', source: 'hours', sourceHandle: 'closed', target: 'closed' },
    { id: 'e4', source: 'welcome', sourceHandle: 'next', target: 'menu' },
  ];
  opts.forEach((o, i) => {
    nodes.push({ id: `t-${o.id}`, type: 'transfer', position: { x: 1180, y: i * 130 }, data: { title: `Transferir: ${o.label}`, departmentId: o.departmentId, text: `Certo! Vou te encaminhar para ${o.label}. Aguarde um instante.` } });
    edges.push({ id: `e-${o.id}`, source: 'menu', sourceHandle: o.id, target: `t-${o.id}` });
  });
  return { nodes, edges };
}

@Controller('flows')
@Roles('admin')
export class FlowsController {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(Flow) private readonly repo: Repository<Flow>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const flows = await this.repo.find({ where: { tenantId: user.tenantId }, order: { name: 'ASC' } });
    const channels = await this.channels.findBy({ tenantId: user.tenantId });
    return flows.map((f) => ({
      id: f.id, name: f.name, publishedAt: f.publishedAt, updatedAt: f.updatedAt,
      hasUnpublishedChanges: JSON.stringify(f.draft) !== JSON.stringify(f.published),
      channels: channels.filter((c) => c.settings?.flowId === f.id).map((c) => c.name),
    }));
  }

  @Get(':id')
  async get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.find(user, id);
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: CreateFlowDto, @ClientIp() ip: string) {
    const depts = await this.departments.find({ where: { tenantId: user.tenantId }, order: { position: 'ASC', name: 'ASC' } });
    const flow = await this.repo.save(this.repo.create({ tenantId: user.tenantId, name: dto.name, draft: starterGraph(depts), published: null }));
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'flow.create', entity: 'flow', entityId: flow.id, ip });
    return flow;
  }

  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateFlowDto) {
    const flow = await this.find(user, id);
    if (dto.name) flow.name = dto.name;
    if (dto.draft) flow.draft = sanitize(dto.draft);
    return this.repo.save(flow);
  }

  /** Valida o rascunho e o torna a versão usada pelos canais. */
  @Post(':id/publish')
  async publish(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    const flow = await this.find(user, id);
    const depts = new Set((await this.departments.findBy({ tenantId: user.tenantId })).map((d) => d.id));
    const errors = validateFlow(flow.draft, depts);
    if (errors.length) throw new BadRequestException({ message: errors[0], errors });
    flow.published = flow.draft;
    flow.publishedAt = new Date();
    await this.repo.save(flow);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'flow.publish', entity: 'flow', entityId: id, ip });
    return flow;
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ClientIp() ip: string) {
    const flow = await this.find(user, id);
    const used = (await this.channels.findBy({ tenantId: user.tenantId })).filter((c) => c.settings?.flowId === id);
    if (used.length) throw new ConflictException(`Fluxo em uso no canal "${used[0]!.name}". Troque o fluxo do canal antes de excluir.`);
    await this.repo.delete(flow.id);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'flow.delete', entity: 'flow', entityId: id, meta: { name: flow.name }, ip });
  }

  private async find(user: AuthUser, id: string) {
    const flow = await this.repo.findOneBy({ id, tenantId: user.tenantId });
    if (!flow) throw new NotFoundException('Fluxo não encontrado');
    return flow;
  }
}
