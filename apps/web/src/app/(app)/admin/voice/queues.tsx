'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, Select } from '@/components/ui';
import { AudioList } from '@/components/voice-audio';
import { api } from '@/lib/api';
import type { Department, UserRow, VoiceQueueRow } from '@/lib/types';

const STRATEGIES: Record<VoiceQueueRow['strategy'], string> = {
  skill: 'Maior habilidade', longest_idle: 'Livre há mais tempo', round_robin: 'Rodízio', fewest_calls: 'Menos chamadas no dia', ring_all: 'Toca em todos',
};
const REASONS = [
  ['timeout', 'Passou da espera máxima'], ['full', 'Fila cheia'], ['empty', 'Ninguém da fila no telefone'], ['closed', 'Fora do horário da fila'],
] as const;
type Reason = (typeof REASONS)[number][0];
const DAYS = [['1', 'Seg'], ['2', 'Ter'], ['3', 'Qua'], ['4', 'Qui'], ['5', 'Sex'], ['6', 'Sáb'], ['0', 'Dom']] as const;

type Hours = NonNullable<VoiceQueueRow['hours']>;
const DEFAULT_HOURS: Hours = {
  enabled: true, timezone: 'America/Sao_Paulo', holidays: [], offHoursMessage: '',
  days: Object.fromEntries(['1', '2', '3', '4', '5'].map((d) => [d, [{ start: '08:00', end: '18:00' }]])),
};

interface Member { userId: string; level: number; skill: number; hours: Hours | null }
interface Form {
  id?: string; main: boolean; name: string; departmentId: string; strategy: VoiceQueueRow['strategy']; membership: 'department' | 'custom'; members: Member[];
  ringSeconds: string; wrapUpSeconds: string; maxWaitSeconds: string; maxWaiting: string;
  tierDelaySeconds: string; agingSeconds: string; stickySeconds: string; announceSeconds: string; callback: boolean;
  survey: boolean; slaSeconds: string; slaTarget: string; alertWaitSeconds: string;
  hours: Hours | null; overflow: Record<Reason, string>; prompts: Record<string, string>;
}

const text = (n: number | null | undefined) => (n ? String(n) : '');
/** Vazio = segue o canal (null no servidor). */
const optional = (s: string) => (s.trim() === '' || Number.isNaN(Number(s)) ? null : Math.round(Number(s)));
const zero = (s: string) => optional(s) ?? 0;

function toForm(departments: Department[], q?: VoiceQueueRow): Form {
  const action = (r: Reason) => {
    const a = q?.overflow?.[r];
    return !a ? '' : a.type === 'announce' ? 'announce' : a.queueId;
  };
  return {
    id: q?.id, main: !!q?.main, name: q?.name ?? '', departmentId: q?.departmentId ?? departments[0]?.id ?? '', strategy: q?.strategy ?? 'skill',
    membership: q?.membership ?? 'department', members: q?.members.map((m) => ({ ...m })) ?? [],
    ringSeconds: text(q?.ringSeconds), wrapUpSeconds: q?.wrapUpSeconds == null ? '' : String(q.wrapUpSeconds), maxWaitSeconds: text(q?.maxWaitSeconds), maxWaiting: text(q?.maxWaiting),
    tierDelaySeconds: text(q?.tierDelaySeconds), agingSeconds: text(q?.agingSeconds), stickySeconds: text(q?.stickySeconds), announceSeconds: text(q?.announceSeconds),
    survey: !!q?.survey, slaSeconds: text(q?.slaSeconds), slaTarget: String(q?.slaTarget ?? 80), alertWaitSeconds: text(q?.alertWaitSeconds),
    callback: !!q?.callback, hours: q?.hours ?? null, overflow: { timeout: action('timeout'), full: action('full'), empty: action('empty'), closed: action('closed') },
    prompts: q?.prompts ?? {},
  };
}

/** Uma faixa por dia da semana (horário da fila ou escala do atendente). */
function HoursRows({ hours, onChange, closed }: { hours: Hours; onChange(h: Hours): void; closed: string }) {
  return (
    <div className="space-y-1">
      {DAYS.map(([d, label]) => {
        const range = hours.days[d]?.[0];
        const day = (ranges: { start: string; end: string }[]) => onChange({ ...hours, days: { ...hours.days, [d]: ranges } });
        const change = (patch: { start?: string; end?: string }) => day([{ ...range!, ...patch }, ...hours.days[d]!.slice(1)]);
        return (
          <div key={d} className="flex items-center gap-2 text-sm">
            <label className="flex w-20 items-center gap-2"><input type="checkbox" checked={!!range} onChange={(e) => day(e.target.checked ? [{ start: '08:00', end: '18:00' }] : [])} /> {label}</label>
            {range ? (
              <>
                <div className="w-32"><Input type="time" className="py-1" value={range.start} onChange={(e) => change({ start: e.target.value })} /></div>
                <span className="text-slate-400">até</span>
                <div className="w-32"><Input type="time" className="py-1" value={range.end} onChange={(e) => change({ end: e.target.value })} /></div>
              </>
            ) : <span className="text-slate-400">{closed}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** Cadastro das filas de telefone: cada setor tem a principal; dá para criar outras (VIP, plantão, noturno...). */
export function Queues({ departments, users, onChange }: { departments: Department[]; users: UserRow[]; onChange(): void }) {
  const [queues, setQueues] = useState<VoiceQueueRow[]>([]);
  const [audioLabels, setAudioLabels] = useState<Record<string, string>>({});
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get<VoiceQueueRow[]>('/voice/queues').then(setQueues).catch(() => {});
    api.get<Record<string, string>>('/voice/queue-prompts').then(setAudioLabels).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const userName = (id: string) => users.find((u) => u.id === id)?.name ?? '...';
  const queueName = (id: string) => queues.find((q) => q.id === id)?.name ?? '...';
  const set = (patch: Partial<Form>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const setMember = (userId: string, patch: Partial<Member>) => set({ members: form!.members.map((m) => (m.userId === userId ? { ...m, ...patch } : m)) });

  async function save() {
    if (!form) return;
    setError('');
    const overflow = Object.fromEntries(REASONS.map(([r]) => [r, form.overflow[r]]).filter(([, v]) => v)
      .map(([r, v]) => [r, v === 'announce' ? { type: 'announce' } : { type: 'queue', queueId: v }]));
    const body = {
      strategy: form.strategy, membership: form.membership, ringSeconds: optional(form.ringSeconds), wrapUpSeconds: optional(form.wrapUpSeconds),
      maxWaitSeconds: optional(form.maxWaitSeconds), maxWaiting: optional(form.maxWaiting), tierDelaySeconds: zero(form.tierDelaySeconds),
      agingSeconds: zero(form.agingSeconds), stickySeconds: zero(form.stickySeconds), announceSeconds: zero(form.announceSeconds), callback: form.callback,
      survey: form.survey, slaSeconds: optional(form.slaSeconds), slaTarget: optional(form.slaTarget) ?? 80, alertWaitSeconds: optional(form.alertWaitSeconds),
      hours: form.hours, overflow, ...(form.main ? {} : { name: form.name.trim(), departmentId: form.departmentId }),
    };
    try {
      const id = form.id ?? (await api.post<{ id: string }>('/voice/queues', body)).id;
      if (form.id) await api.patch(`/voice/queues/${id}`, body);
      if (form.membership === 'custom') await api.put(`/voice/queues/${id}/members`, { members: form.members });
      setForm(null);
      load();
      onChange();
    } catch (e) { setError((e as Error).message); }
  }

  async function remove() {
    if (!form?.id || !confirm(`Excluir a fila "${form.name}"? As chamadas esperando nela vão para a fila principal do setor.`)) return;
    try {
      await api.del(`/voice/queues/${form.id}`);
      setForm(null);
      load();
      onChange();
    } catch (e) { setError((e as Error).message); }
  }

  const current = queues.find((q) => q.id === form?.id);
  const numberField = (label: string, key: keyof Form, hint: string, placeholder = '') => (
    <Field label={label} hint={hint}>
      <Input inputMode="numeric" value={form![key] as string} placeholder={placeholder} onChange={(e) => set({ [key]: e.target.value })} />
    </Field>
  );

  return (
    <Card className="space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">Filas</h2>
          <p className="text-xs text-slate-500">Cada setor tem a sua fila principal. Crie outras para separar atendimentos (VIP, plantão, retenção) e use-as nas teclas da URA.</p>
        </div>
        <Button variant="secondary" disabled={!departments.length} onClick={() => { setError(''); setForm(toForm(departments)); }}>+ Fila</Button>
      </div>
      <ul className="divide-y divide-slate-100 text-sm">
        {queues.map((q) => (
          <li key={q.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{q.name}</span>
                <Badge color={q.main ? 'blue' : 'purple'}>{q.main ? 'Setor' : q.departmentName}</Badge>
                <Badge color="gray">{STRATEGIES[q.strategy]}</Badge>
                {q.callback && <Badge color="green">Retorno</Badge>}
              </div>
              <div className="truncate text-xs text-slate-500">
                {q.members.length ? q.members.map((m) => `${userName(m.userId)}${m.level > 1 ? ` (reserva ${m.level})` : ''}`).join(', ') : 'Sem atendentes'}
              </div>
              {Object.entries(q.overflow ?? {}).map(([r, a]) => a && (
                <div key={r} className="text-xs text-slate-500">
                  {REASONS.find(([k]) => k === r)?.[1]}: {a.type === 'queue' ? `vai para ${queueName(a.queueId)}` : 'avisa e encerra'}
                </div>
              ))}
            </div>
            <Button variant="ghost" onClick={() => { setError(''); setForm(toForm(departments, q)); }}>Editar</Button>
          </li>
        ))}
      </ul>

      {form && (
        <Modal open wide title={form.id ? `Fila ${form.name}` : 'Nova fila'} onClose={() => setForm(null)}
          footer={<>
            {form.id && !form.main && <Button variant="ghost" className="mr-auto text-red-600" onClick={remove}>Excluir fila</Button>}
            <Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button>
          </>}>
          <div className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
            {!form.main && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="Nome"><Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Suporte VIP" /></Field>
                <Field label="Setor" hint="A conversa fica neste setor">
                  <Select value={form.departmentId} onChange={(e) => set({ departmentId: e.target.value })}>
                    {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </Select>
                </Field>
              </div>
            )}
            <Field label="Como distribuir as chamadas">
              <Select value={form.strategy} onChange={(e) => set({ strategy: e.target.value as Form['strategy'] })}>
                {Object.entries(STRATEGIES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </Select>
            </Field>

            <div className="text-sm font-semibold text-slate-700">Atendentes</div>
            <p className="-mt-3 text-xs text-slate-500">Titular atende primeiro; a reserva entra quando ele demora ou não está no telefone. A escala limita os dias e horários de cada um nesta fila.</p>
            <Select value={form.membership} onChange={(e) => set({ membership: e.target.value as Form['membership'] })}>
              <option value="department">Todos os membros do setor (habilidade definida abaixo, na tela)</option>
              <option value="custom">Escolher atendentes, habilidade e reserva</option>
            </Select>
            {form.membership === 'custom' && (
              <div className="space-y-1">
                {users.filter((u) => u.active !== false).map((u) => {
                  const m = form.members.find((x) => x.userId === u.id);
                  return (
                    <div key={u.id} className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <label className="flex min-w-40 flex-1 items-center gap-2">
                        <input type="checkbox" checked={!!m}
                          onChange={(e) => set({ members: e.target.checked ? [...form.members, { userId: u.id, level: 1, skill: 5, hours: null }] : form.members.filter((x) => x.userId !== u.id) })} />
                        {u.name}
                      </label>
                      {m && (
                        <>
                          <div className="w-40">
                            <Select className="py-1 text-xs" aria-label={`Nível de ${u.name}`} value={m.level} onChange={(e) => setMember(u.id, { level: Number(e.target.value) })}>
                              <option value={1}>Titular</option>
                              {[2, 3, 4, 5].map((n) => <option key={n} value={n}>Reserva nível {n}</option>)}
                            </Select>
                          </div>
                          <div className="w-36">
                            <Select className="py-1 text-xs" aria-label={`Habilidade de ${u.name}`} value={m.skill} onChange={(e) => setMember(u.id, { skill: Number(e.target.value) })}>
                              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>Habilidade {n}</option>)}
                            </Select>
                          </div>
                          <label className="flex items-center gap-1.5 text-xs">
                            <input type="checkbox" checked={!!m.hours?.enabled} onChange={(e) => setMember(u.id, { hours: e.target.checked ? DEFAULT_HOURS : null })} />
                            Escala
                          </label>
                        </>
                      )}
                    </div>
                    {m?.hours?.enabled && (
                      <div className="ml-6 rounded-lg bg-slate-50 p-2">
                        <HoursRows hours={m.hours} onChange={(hours) => setMember(u.id, { hours })} closed="Folga" />
                      </div>
                    )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="text-sm font-semibold text-slate-700">Tempos e limites</div>
            <p className="-mt-3 text-xs text-slate-500">Vazio = usa o que está na linha de telefone.</p>
            <div className="grid grid-cols-2 gap-3">
              {numberField('Toque (s)', 'ringSeconds', '5 a 60')}
              {numberField('Pós-atendimento (s)', 'wrapUpSeconds', '0 a 300')}
              {numberField('Espera máxima (s)', 'maxWaitSeconds', '15 a 3600')}
              {numberField('Máximo na fila', 'maxWaiting', 'Vazio = sem limite')}
            </div>
            <div className="grid grid-cols-2 gap-3">
              {numberField('Reserva entra após (s)', 'tierDelaySeconds', 'Por nível', '0')}
              {numberField('Prioridade sobe a cada (s)', 'agingSeconds', 'De espera; 0 = não', '0')}
              {numberField('Mesmo atendente por (s)', 'stickySeconds', 'Cliente que volta', '0')}
              {numberField('Anunciar posição a cada (s)', 'announceSeconds', '0 = não; grave as frases de posição na linha', '0')}
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={form.callback} onChange={(e) => set({ callback: e.target.checked })} />
              <span>Oferecer retorno (tecla 1)
                <span className="block text-xs text-slate-500">O cliente desliga sem perder o lugar e a central liga quando houver atendente. Exige ligações de saída ligadas na linha; envie os áudios “oferta de retorno” e “confirmação” na linha.</span></span>
            </label>

            <div className="text-sm font-semibold text-slate-700">Meta e satisfação</div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {numberField('Atender em até (s)', 'slaSeconds', 'Vazio = meta da linha', '20')}
              {numberField('Meta de nível de serviço (%)', 'slaTarget', 'Ex.: 80', '80')}
              {numberField('Alertar no painel com espera de (s)', 'alertWaitSeconds', 'Vazio = sem alerta', '60')}
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={form.survey} onChange={(e) => set({ survey: e.target.checked })} />
              <span>Pesquisa ao fim da ligação (nota de 1 a 5)
                <span className="block text-xs text-slate-500">Depois que o atendente desliga, o cliente tecla a nota. Envie o áudio “pesquisa” na linha de telefone; sem ele a ligação encerra direto.</span></span>
            </label>

            <div className="text-sm font-semibold text-slate-700">Para onde vai quando não dá para atender</div>
            <div className="grid gap-3 md:grid-cols-2">
              {REASONS.map(([r, label]) => (
                <Field key={r} label={label}>
                  <Select value={form.overflow[r]} onChange={(e) => set({ overflow: { ...form.overflow, [r]: e.target.value } })}>
                    <option value="">{r === 'empty' ? 'Continua esperando' : r === 'timeout' ? 'Usar o transbordo da linha' : 'Avisar e encerrar'}</option>
                    {(r === 'timeout' || r === 'empty') && <option value="announce">Avisar e encerrar</option>}
                    {queues.filter((q) => q.id !== form.id).map((q) => <option key={q.id} value={q.id}>Ir para {q.name}</option>)}
                  </Select>
                </Field>
              ))}
            </div>

            <div className="text-sm font-semibold text-slate-700">Horário da fila</div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={!!form.hours?.enabled} onChange={(e) => set({ hours: e.target.checked ? form.hours ? { ...form.hours, enabled: true } : DEFAULT_HOURS : null })} />
              Esta fila tem horário próprio
            </label>
            {form.hours?.enabled && <HoursRows hours={form.hours} onChange={(hours) => set({ hours })} closed="Fechada" />}

            <div className="text-sm font-semibold text-slate-700">Áudios desta fila</div>
            {current
              ? <AudioList base={`/voice/queues/${current.id}`} labels={audioLabels} sent={current.prompts ?? {}} onChange={load} />
              : <p className="text-xs text-slate-500">Salve a fila para enviar os áudios dela.</p>}
            <ErrorText>{error}</ErrorText>
          </div>
        </Modal>
      )}
    </Card>
  );
}
