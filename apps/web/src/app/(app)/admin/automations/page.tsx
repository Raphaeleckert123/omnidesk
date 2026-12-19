'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import type { AutomationAction, AutomationRule, AutomationRun, AutomationTrigger, Department } from '@/lib/types';

const TRIGGER: Record<AutomationTrigger, string> = {
  sla_breached: 'O SLA estourar', stalled: 'O atendimento ficar parado (cliente sem resposta)', closed: 'O atendimento for encerrado', reopened: 'O atendimento for reaberto',
};
const ACTION: Record<AutomationAction['type'], string> = {
  set_priority: 'Mudar a prioridade', transfer: 'Transferir para um setor', notify: 'Avisar supervisores e responsável (alerta na tela)',
  note: 'Escrever uma nota interna', send_message: 'Enviar mensagem ao cliente',
};
const PRIORITY = ['Normal', 'Alta', 'Urgente'];
const RUN_COLOR = { ok: 'green', retrying: 'yellow', failed: 'red' } as const;
const RUN_LABEL = { ok: 'concluída', retrying: 'tentando de novo', failed: 'falhou' } as const;

const blank = (type: AutomationAction['type'], departments: Department[]): AutomationAction =>
  type === 'set_priority' ? { type, priority: 2 } : type === 'transfer' ? { type, departmentId: departments[0]?.id ?? '' } : { type, text: '' };

export default function AutomationsPage() {
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [form, setForm] = useState<Partial<AutomationRule> | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get<AutomationRule[]>('/automations').then(setRules).catch(() => {});
    api.get<AutomationRun[]>('/automations/runs?limit=30').then(setRuns).catch(() => {});
  }, []);
  useEffect(() => { load(); api.get<Department[]>('/departments').then(setDepartments).catch(() => {}); }, [load]);

  async function save() {
    if (!form) return;
    setError('');
    const body = { name: form.name, trigger: form.trigger, enabled: form.enabled ?? true, conditions: form.conditions ?? {}, actions: form.actions ?? [] };
    try {
      if (form.id) await api.patch(`/automations/${form.id}`, body); else await api.post('/automations', body);
      setForm(null); load();
    } catch (e) { setError((e as Error).message); }
  }

  const setAction = (i: number, a: AutomationAction) => form && setForm({ ...form, actions: (form.actions ?? []).map((x, j) => (j === i ? a : x)) });
  const deptName = (id?: string) => departments.find((d) => d.id === id)?.name ?? 'setor removido';

  const describe = (a: AutomationAction) =>
    a.type === 'set_priority' ? `prioridade → ${PRIORITY[a.priority]}` : a.type === 'transfer' ? `transferir → ${deptName(a.departmentId)}` : `${ACTION[a.type].split(' (')[0]!.toLowerCase()}: “${a.text}”`;

  return (
    <div className="max-w-4xl">
      <PageHeader title="Automações" description="Regras do tipo “quando acontecer X, faça Y”: escalonar por SLA, avisar a equipe, agradecer ao encerrar. Cada execução fica no histórico."
        actions={<Button onClick={() => { setError(''); setForm({ name: '', trigger: 'sla_breached', enabled: true, conditions: {}, actions: [blank('set_priority', departments)] }); }}>Nova regra</Button>} />
      <Card>
        <ul>
          {rules.map((r) => (
            <li key={r.id} className="flex items-start justify-between gap-4 border-b border-slate-100 p-4 last:border-0">
              <div className="min-w-0">
                <div className="font-medium">{r.name} {!r.enabled && <Badge color="gray">pausada</Badge>}</div>
                <p className="text-sm text-slate-600">Quando {TRIGGER[r.trigger].toLowerCase()}
                  {r.conditions.departmentId && <> · setor {deptName(r.conditions.departmentId)}</>}
                  {r.conditions.minPriority ? <> · prioridade {PRIORITY[r.conditions.minPriority]!.toLowerCase()} ou mais</> : null}</p>
                <p className="text-sm text-slate-500">{r.actions.map(describe).join(' → ')}</p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button variant="ghost" onClick={async () => { await api.patch(`/automations/${r.id}`, { enabled: !r.enabled }); load(); }}>{r.enabled ? 'Pausar' : 'Ativar'}</Button>
                <Button variant="ghost" onClick={() => { setError(''); setForm(r); }}>Editar</Button>
                <Button variant="ghost" className="text-red-600" onClick={async () => { if (confirm(`Excluir a regra “${r.name}”?`)) { await api.del(`/automations/${r.id}`); load(); } }}>Excluir</Button>
              </div>
            </li>
          ))}
          {rules.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhuma regra ainda.</li>}
        </ul>
      </Card>

      <h2 className="mb-2 mt-6 text-sm font-semibold uppercase tracking-wide text-slate-500">Últimas execuções</h2>
      <Card>
        <ul>
          {runs.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2.5 text-sm last:border-0">
              <span className="min-w-0 truncate"><span className="font-medium">{r.ruleName}</span>
                {r.error && <span className="ml-2 text-xs text-red-600">{r.error}</span>}</span>
              <span className="flex shrink-0 items-center gap-2 text-xs text-slate-500">
                {r.attempts > 1 && <span>{r.attempts} tentativas</span>}
                <Badge color={RUN_COLOR[r.status]}>{RUN_LABEL[r.status]}</Badge>
                {new Date(r.createdAt).toLocaleString('pt-BR')}
              </span>
            </li>
          ))}
          {runs.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhuma execução ainda.</li>}
        </ul>
      </Card>

      {form && (
        <Modal open wide title={form.id ? 'Editar regra' : 'Nova regra'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save} disabled={!form.name?.trim() || !(form.actions ?? []).length}>Salvar</Button></>}>
          <Field label="Nome"><Input maxLength={80} value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
          <Field label="Quando">
            <Select value={form.trigger} onChange={(e) => setForm({ ...form, trigger: e.target.value as AutomationTrigger })}>
              {(Object.keys(TRIGGER) as AutomationTrigger[]).map((t) => <option key={t} value={t}>{TRIGGER[t]}</option>)}
            </Select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Só no setor" hint="Opcional">
              <Select value={form.conditions?.departmentId ?? ''} onChange={(e) => setForm({ ...form, conditions: { ...form.conditions, departmentId: e.target.value || undefined } })}>
                <option value="">Qualquer setor</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            </Field>
            <Field label="Só se a prioridade for" hint="Opcional">
              <Select value={form.conditions?.minPriority ?? 0} onChange={(e) => setForm({ ...form, conditions: { ...form.conditions, minPriority: Number(e.target.value) || undefined } })}>
                <option value={0}>Qualquer</option><option value={1}>Alta ou mais</option><option value={2}>Urgente</option>
              </Select>
            </Field>
          </div>
          <div className="mt-2 text-sm font-medium">Então</div>
          {(form.actions ?? []).map((a, i) => (
            <div key={i} className="mb-2 rounded border border-slate-200 p-3">
              <div className="flex gap-2">
                <Select value={a.type} onChange={(e) => setAction(i, blank(e.target.value as AutomationAction['type'], departments))}>
                  {(Object.keys(ACTION) as AutomationAction['type'][]).map((t) => <option key={t} value={t}>{ACTION[t]}</option>)}
                </Select>
                <Button variant="ghost" className="text-red-600" onClick={() => setForm({ ...form, actions: (form.actions ?? []).filter((_, j) => j !== i) })}>Remover</Button>
              </div>
              {a.type === 'set_priority' && (
                <Select className="mt-2" value={a.priority} onChange={(e) => setAction(i, { type: 'set_priority', priority: Number(e.target.value) as 0 | 1 | 2 })}>
                  {PRIORITY.map((p, n) => <option key={p} value={n}>{p}</option>)}
                </Select>
              )}
              {a.type === 'transfer' && (
                <Select className="mt-2" value={a.departmentId} onChange={(e) => setAction(i, { type: 'transfer', departmentId: e.target.value })}>
                  {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              )}
              {(a.type === 'notify' || a.type === 'note' || a.type === 'send_message') && (
                <Textarea className="mt-2" rows={2} maxLength={1000} value={a.text} placeholder="Pode usar {{nome}} e {{protocolo}}"
                  onChange={(e) => setAction(i, { type: a.type, text: e.target.value })} />
              )}
            </div>
          ))}
          {(form.actions ?? []).length < 5 && <Button variant="secondary" onClick={() => setForm({ ...form, actions: [...(form.actions ?? []), blank('notify', departments)] })}>Adicionar ação</Button>}
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
