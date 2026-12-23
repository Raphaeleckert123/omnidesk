import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../common/types.js';
import { Department, DepartmentMember, User, VoiceQueue, VoiceQueueMember } from '../entities/index.js';
import type { BusinessHours } from '../entities/tenant.entity.js';
import type { OverflowAction, QueueOverflow } from '../entities/voice-queue.entity.js';
import { queueSounds, removePrompt, removeSounds, savePrompt, type QueuePromptName } from './prompts.js';

/** Fila com tudo o que a central precisa para distribuir (em memória, atualizada a cada poucos segundos). */
export interface QueueRuntime {
  queue: VoiceQueue;
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  members: Map<string, { level: number; skill: number; hours: BusinessHours | null }>;
}

const CACHE_MS = 10_000;

/** Cadastro das filas de telefone e a visão delas usada na distribuição. */
@Injectable()
export class VoiceQueuesService {
  private cache = new Map<string, { at: number; queues: Map<string, QueueRuntime> }>();

  constructor(
    private readonly audit: AuditService,
    @InjectRepository(VoiceQueue) private readonly queues: Repository<VoiceQueue>,
    @InjectRepository(VoiceQueueMember) private readonly queueMembers: Repository<VoiceQueueMember>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(DepartmentMember) private readonly departmentMembers: Repository<DepartmentMember>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  invalidate(tenantId: string) {
    this.cache.delete(tenantId);
  }

  /** Quando o cache de membros foi montado (a distribuição confere no banco se estiver "velho" e ninguém servir). */
  cacheAge(tenantId: string) {
    const hit = this.cache.get(tenantId);
    return hit ? Date.now() - hit.at : Infinity;
  }

  /** Todo setor tem a fila principal (mesmo id): cria as que faltarem. */
  private async ensureMain(tenantId: string) {
    await this.queues.query(
      `INSERT INTO voice_queues (id, "tenantId", "departmentId", position)
       SELECT d.id, d."tenantId", d.id, d.position FROM departments d
       WHERE d."tenantId" = $1 AND NOT EXISTS (SELECT 1 FROM voice_queues q WHERE q.id = d.id)
       ON CONFLICT (id) DO NOTHING`,
      [tenantId],
    );
  }

  /** Filas da empresa com nomes e membros, em cache curto. */
  async runtime(tenantId: string): Promise<Map<string, QueueRuntime>> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.queues;
    await this.ensureMain(tenantId);
    const [queues, depts, deptMembers, own] = await Promise.all([
      this.queues.find({ where: { tenantId }, order: { position: 'ASC', createdAt: 'ASC' } }),
      this.departments.find({ where: { tenantId }, order: { position: 'ASC', name: 'ASC' } }),
      // Direto do banco, sem montar as entidades: são milhares de linhas numa central grande.
      this.departmentMembers.query('SELECT "departmentId", "userId", "voiceSkill" FROM department_members WHERE "tenantId" = $1', [tenantId]) as Promise<Pick<DepartmentMember, 'departmentId' | 'userId' | 'voiceSkill'>[]>,
      this.queueMembers.query('SELECT "queueId", "userId", level, skill, hours FROM voice_queue_members WHERE "tenantId" = $1', [tenantId]) as Promise<Pick<VoiceQueueMember, 'queueId' | 'userId' | 'level' | 'skill' | 'hours'>[]>,
    ]);
    const deptById = new Map(depts.map((d) => [d.id, d]));
    const map = new Map<string, QueueRuntime>();
    // Ordem dos setores primeiro (a fila principal é a que aparece antes), depois as filas extras.
    const sorted = [...queues].sort((a, b) => {
      const da = deptById.get(a.departmentId);
      const db = deptById.get(b.departmentId);
      return (da?.position ?? 0) - (db?.position ?? 0) || (da?.name ?? '').localeCompare(db?.name ?? '') || Number(a.id !== a.departmentId) - Number(b.id !== b.departmentId) || a.position - b.position;
    });
    for (const q of sorted) {
      const dept = deptById.get(q.departmentId);
      if (!dept) continue;
      const members = new Map<string, { level: number; skill: number; hours: BusinessHours | null }>();
      if (q.membership === 'custom') {
        for (const m of own) if (m.queueId === q.id) members.set(m.userId, { level: m.level, skill: m.skill, hours: m.hours });
      } else {
        for (const m of deptMembers) if (m.departmentId === q.departmentId) members.set(m.userId, { level: 1, skill: m.voiceSkill ?? 5, hours: null });
      }
      map.set(q.id, {
        queue: q, id: q.id, departmentId: dept.id, departmentName: dept.name,
        name: q.id === q.departmentId ? dept.name : (q.name ?? dept.name), members,
      });
    }
    this.cache.set(tenantId, { at: Date.now(), queues: map });
    return map;
  }

  /** O atendente está em alguma fila? (para poder entrar no telefone) */
  async memberOfAny(tenantId: string, userId: string) {
    const member = async () => [...(await this.runtime(tenantId)).values()].some((q) => q.members.has(userId));
    if (await member()) return true;
    // Pode ter acabado de entrar na fila: confere no banco (só neste caso; no começo do turno entram centenas juntos).
    this.invalidate(tenantId);
    return member();
  }

  // ---------------- Cadastro ----------------

  async list(tenantId: string) {
    this.invalidate(tenantId);
    const map = await this.runtime(tenantId);
    return [...map.values()].map((r) => ({
      ...r.queue,
      name: r.name,
      departmentName: r.departmentName,
      main: r.id === r.departmentId,
      members: [...r.members.entries()].map(([userId, m]) => ({ userId, level: m.level, skill: m.skill, hours: m.hours })),
    }));
  }

  private async validate(tenantId: string, id: string | null, dto: Partial<VoiceQueue>) {
    const all = await this.runtime(tenantId);
    for (const action of Object.values(dto.overflow ?? {}) as (OverflowAction | undefined)[]) {
      if (action?.type !== 'queue') continue;
      if (action.queueId === id) throw new BadRequestException('A fila não pode transbordar para ela mesma');
      if (!all.has(action.queueId)) throw new BadRequestException('Fila de transbordo inválida');
    }
  }

  async create(user: AuthUser, dto: Partial<VoiceQueue> & { departmentId: string; name: string }, ip: string) {
    const tenantId = user.tenantId;
    if (!(await this.departments.existsBy({ id: dto.departmentId, tenantId }))) throw new BadRequestException('Setor inválido');
    this.invalidate(tenantId);
    await this.runtime(tenantId);
    await this.validate(tenantId, null, dto);
    const name = dto.name.trim();
    await this.assertName(tenantId, name, null);
    const q = await this.queues.save(this.queues.create({ ...dto, name, id: crypto.randomUUID(), tenantId }));
    this.invalidate(tenantId);
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.queue_create', entity: 'voice_queue', entityId: q.id, meta: { name, departmentId: dto.departmentId }, ip });
    return q;
  }

  private async assertName(tenantId: string, name: string, exceptId: string | null) {
    const same = [...(await this.runtime(tenantId)).values()].find((q) => q.name.toLowerCase() === name.toLowerCase() && q.id !== exceptId);
    if (same) throw new ConflictException('Já existe uma fila com este nome');
  }

  async update(user: AuthUser, id: string, dto: Partial<VoiceQueue>, ip: string) {
    const tenantId = user.tenantId;
    this.invalidate(tenantId);
    await this.runtime(tenantId);
    const q = await this.queues.findOneBy({ id, tenantId });
    if (!q) throw new NotFoundException('Fila não encontrada');
    const main = q.id === q.departmentId;
    if (main && (dto.name !== undefined || dto.departmentId !== undefined)) throw new BadRequestException('A fila principal usa o nome e o setor do próprio setor');
    if (dto.departmentId && !(await this.departments.existsBy({ id: dto.departmentId, tenantId }))) throw new BadRequestException('Setor inválido');
    if (dto.name !== undefined && dto.name !== null) {
      dto.name = dto.name.trim();
      await this.assertName(tenantId, dto.name, id);
    }
    await this.validate(tenantId, id, dto);
    await this.queues.update({ id, tenantId }, dto);
    this.invalidate(tenantId);
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.queue_update', entity: 'voice_queue', entityId: id, meta: { ...dto }, ip });
    return this.queues.findOneBy({ id, tenantId });
  }

  async remove(user: AuthUser, id: string, ip: string) {
    const tenantId = user.tenantId;
    const q = await this.queues.findOneBy({ id, tenantId });
    if (!q) throw new NotFoundException('Fila não encontrada');
    if (q.id === q.departmentId) throw new BadRequestException('A fila principal do setor não pode ser excluída');
    await this.queueMembers.delete({ queueId: id, tenantId });
    await this.queues.delete({ id, tenantId });
    await removeSounds(queueSounds(id));
    this.invalidate(tenantId);
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.queue_delete', entity: 'voice_queue', entityId: id, meta: { name: q.name }, ip });
  }

  /** Lista própria de atendentes da fila (só vale com "membership = custom"). */
  async setMembers(user: AuthUser, id: string, members: { userId: string; level?: number; skill?: number; hours?: BusinessHours | null }[], ip: string) {
    const tenantId = user.tenantId;
    this.invalidate(tenantId);
    await this.runtime(tenantId);
    const q = await this.queues.findOneBy({ id, tenantId });
    if (!q) throw new NotFoundException('Fila não encontrada');
    const ids = members.map((m) => m.userId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Atendente repetido na lista');
    if (ids.length && (await this.users.countBy({ id: In(ids), tenantId, active: true })) !== ids.length) throw new BadRequestException('Atendente inválido');
    await this.queues.manager.transaction(async (em) => {
      await em.delete(VoiceQueueMember, { queueId: id, tenantId });
      if (members.length) await em.insert(VoiceQueueMember, members.map((m) => ({ queueId: id, userId: m.userId, tenantId, level: m.level ?? 1, skill: m.skill ?? 5, hours: m.hours ?? null })));
      await em.update(VoiceQueue, { id, tenantId }, { membership: 'custom' });
    });
    this.invalidate(tenantId);
    await this.audit.log({ tenantId, userId: user.id, action: 'voice.queue_members', entity: 'voice_queue', entityId: id, meta: { count: members.length }, ip });
    return { ok: true };
  }

  /** Setor excluído: apaga as filas dele e quem transbordava para elas passa a só avisar. */
  async removeDepartment(tenantId: string, departmentId: string) {
    const mine = await this.queues.find({ where: { tenantId, departmentId } });
    for (const q of mine) {
      await this.queueMembers.delete({ queueId: q.id, tenantId });
      await removeSounds(queueSounds(q.id));
    }
    await this.queues.delete({ tenantId, departmentId });
    this.invalidate(tenantId);
  }

  /** Fila da empresa (a principal de um setor é criada na primeira consulta). */
  async owned(tenantId: string, id: string) {
    const rt = (await this.runtime(tenantId)).get(id);
    if (!rt) throw new NotFoundException('Fila não encontrada');
    return rt.queue;
  }

  /** Envia (ou, sem arquivo, remove) um áudio próprio da fila. */
  async setPrompt(user: AuthUser, id: string, name: QueuePromptName, file: Buffer | null, ip: string) {
    const q = await this.owned(user.tenantId, id);
    let audio: { seconds: number; source: string } | undefined;
    if (file) audio = await savePrompt(queueSounds(q.id), name, file);
    else await removePrompt(queueSounds(q.id), name);
    const prompts = { ...q.prompts };
    if (file) prompts[name] = new Date().toISOString();
    else delete prompts[name];
    await this.queues.update({ id: q.id, tenantId: user.tenantId }, { prompts });
    this.invalidate(user.tenantId);
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: file ? 'voice.prompt' : 'voice.prompt_delete', entity: 'voice_queue', entityId: q.id,
      meta: { name, ...(audio ? { seconds: audio.seconds, source: audio.source } : {}) }, ip,
    });
    return { ok: true, prompts, seconds: audio?.seconds };
  }

  /** Transbordo padrão antigo (um setor configurado no canal). */
  static legacy(overflow: QueueOverflow, departmentId: string | null | undefined): QueueOverflow {
    return departmentId && !overflow.timeout ? { ...overflow, timeout: { type: 'queue', queueId: departmentId } } : overflow;
  }
}
