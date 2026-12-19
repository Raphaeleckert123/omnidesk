'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select } from '@/components/ui';
import { QueueRules } from '@/components/queue-rules';
import { api } from '@/lib/api';
import type { Department } from '@/lib/types';

const DIST_LABEL = { least_busy: 'Menos ocupado', round_robin: 'Rodízio', manual: 'Manual (atendente puxa da fila)' } as const;
type Form = { id?: string; name: string; description: string; distribution: Department['distribution']; position: number; first: string; resolution: string; stalled: string };

export default function DepartmentsPage() {
  const [items, setItems] = useState<Department[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => { api.get<Department[]>('/departments').then(setItems).catch(() => {}); }, []);
  useEffect(load, [load]);

  async function save() {
    if (!form) return;
    setError('');
    const num = (v: string) => (v.trim() === '' ? null : Number(v));
    const body = { name: form.name, description: form.description, distribution: form.distribution, position: form.position, slaFirstResponseMin: num(form.first), slaResolutionMin: num(form.resolution), stalledMin: num(form.stalled) };
    try {
      if (form.id) await api.patch(`/departments/${form.id}`, body);
      else await api.post('/departments', body);
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  async function remove(d: Department) {
    if (!confirm(`Excluir o setor "${d.name}"?`)) return;
    try { await api.del(`/departments/${d.id}`); load(); } catch (e) { alert((e as Error).message); }
  }

  return (
    <div className="max-w-4xl">
      <PageHeader title="Setores" description="Organize a equipe e defina como as conversas são distribuídas. A ordem define a numeração do menu automático."
        actions={<Button onClick={() => { setError(''); setForm({ name: '', description: '', distribution: 'least_busy', position: items.length + 1, first: '', resolution: '', stalled: '' }); }}>Novo setor</Button>} />
      <QueueRules />
      <div className="space-y-3">
        {items.map((d) => (
          <Card key={d.id} className="flex items-center justify-between p-4">
            <div>
              <div className="flex items-center gap-2 font-medium">{d.position}. {d.name} <Badge color="blue">{DIST_LABEL[d.distribution]}</Badge></div>
              {d.description && <p className="text-sm text-slate-500">{d.description}</p>}
              <p className="mt-1 text-xs text-slate-500">{d.memberIds.length} membro(s){d.slaFirstResponseMin ? ` · 1ª resposta em ${d.slaFirstResponseMin} min` : ''}{d.slaResolutionMin ? ` · resolução em ${d.slaResolutionMin} min` : ''}{d.stalledMin ? ` · alerta se parado ${d.stalledMin} min` : ''}</p>
            </div>
            <div className="flex gap-1">
              <Button variant="ghost" onClick={() => { setError(''); setForm({ id: d.id, name: d.name, description: d.description ?? '', distribution: d.distribution, position: d.position, first: d.slaFirstResponseMin?.toString() ?? '', resolution: d.slaResolutionMin?.toString() ?? '', stalled: d.stalledMin?.toString() ?? '' }); }}>Editar</Button>
              <Button variant="ghost" className="text-red-600" onClick={() => remove(d)}>Excluir</Button>
            </div>
          </Card>
        ))}
      </div>
      {form && (
        <Modal open title={form.id ? 'Editar setor' : 'Novo setor'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Descrição"><Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Distribuição">
              <Select value={form.distribution} onChange={(e) => setForm({ ...form, distribution: e.target.value as Form['distribution'] })}>
                {Object.entries(DIST_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </Select>
            </Field>
            <Field label="Ordem no menu"><Input type="number" min={0} value={form.position} onChange={(e) => setForm({ ...form, position: Number(e.target.value) })} /></Field>
          </div>
          <h3 className="pt-1 text-sm font-semibold">Metas de atendimento (SLA)</h3>
          <div className="grid grid-cols-3 gap-3">
            <Field label="1ª resposta (min)"><Input type="number" min={1} value={form.first} placeholder="sem meta" onChange={(e) => setForm({ ...form, first: e.target.value })} /></Field>
            <Field label="Resolução (min)"><Input type="number" min={1} value={form.resolution} placeholder="sem meta" onChange={(e) => setForm({ ...form, resolution: e.target.value })} /></Field>
            <Field label="Alerta se parado (min)"><Input type="number" min={1} value={form.stalled} placeholder="sem alerta" onChange={(e) => setForm({ ...form, stalled: e.target.value })} /></Field>
          </div>
          <p className="text-xs text-slate-500">Atendente e supervisor são avisados quando a meta estoura ou o cliente fica esperando além do limite. Vazio = sem meta.</p>
          <p className="text-xs text-slate-500">Os membros do setor são definidos na tela de Usuários.</p>
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
