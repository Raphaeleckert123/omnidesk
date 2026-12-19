'use client';
import { useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

interface Q { pullMode: 'block' | 'off'; pullExtra: number; supervisorsExempt: boolean; highDemand: { enabled: boolean; queueAbove: number; message: string } }

/** Regras da fila: limite ao puxar conversa à mão e aviso automático de alta demanda ao cliente. */
export function QueueRules() {
  const [q, setQ] = useState<Q | null>(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { api.get<Q>('/settings/queue').then(setQ).catch(() => {}); }, []);
  if (!q) return null;
  const d = q.highDemand;
  async function save() {
    setErr(''); setSaved(false);
    try {
      setQ(await api.put<Q>('/settings/queue', { pullMode: q!.pullMode, pullExtra: q!.pullExtra, supervisorsExempt: q!.supervisorsExempt, demandEnabled: d.enabled, demandAbove: d.queueAbove, demandMessage: d.message }));
      setSaved(true);
    } catch (e) { setErr((e as Error).message); }
  }
  return (
    <Card className="mb-4 space-y-4 p-5">
      <div>
        <h2 className="font-semibold">Regras da fila</h2>
        <p className="text-sm text-slate-500">O limite de atendimentos simultâneos de cada atendente é definido em Usuários. Aqui você decide como ele vale ao puxar da fila à mão e quando avisar o cliente de alta demanda.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Ao puxar da fila à mão" hint="A distribuição automática sempre respeita o limite.">
          <Select value={q.pullMode} onChange={(e) => setQ({ ...q, pullMode: e.target.value as Q['pullMode'] })}>
            <option value="block">Respeitar o limite do atendente</option>
            <option value="off">Sem limite</option>
          </Select>
        </Field>
        <Field label="Vagas extras ao puxar" hint="Somadas ao limite de cada atendente, só para quem puxa à mão.">
          <Input type="number" min={0} max={50} value={q.pullExtra} onChange={(e) => setQ({ ...q, pullExtra: Math.min(50, Math.max(0, Number(e.target.value) || 0)) })} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={q.supervisorsExempt} onChange={(e) => setQ({ ...q, supervisorsExempt: e.target.checked })} /> Supervisores e administradores podem passar do limite</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.enabled} onChange={(e) => setQ({ ...q, highDemand: { ...d, enabled: e.target.checked } })} /> Avisar o cliente automaticamente quando a demanda está alta</label>
      {d.enabled && (
        <div className="space-y-3">
          <Field label="Avisar quando houver pelo menos esta quantidade de pessoas na frente">
            <Input type="number" min={1} value={d.queueAbove} onChange={(e) => setQ({ ...q, highDemand: { ...d, queueAbove: Math.max(1, Number(e.target.value) || 1) } })} />
          </Field>
          <Field label="Mensagem ao cliente" hint="Use {{fila}} para o número de pessoas na frente.">
            <Textarea rows={3} value={d.message} onChange={(e) => setQ({ ...q, highDemand: { ...d, message: e.target.value } })} />
          </Field>
        </div>
      )}
      <ErrorText>{err}</ErrorText>
      <div className="flex items-center gap-3"><Button onClick={save}>Salvar</Button>{saved && <span className="text-sm text-green-600">Salvo</span>}</div>
    </Card>
  );
}
