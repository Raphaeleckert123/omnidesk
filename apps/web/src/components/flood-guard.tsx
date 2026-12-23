'use client';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { useReconnected, useSocketEvent } from '@/lib/socket';

interface Flood {
  enabled: boolean; perContactPerMin: number; newPerMin: number; containMin: number; notice: string;
  containments: { channelId: string; channel: string; since: string; ttl: number }[];
}

/** Proteção contra flood de atendimentos: limites, canais em contenção agora e botão para liberar. */
export function FloodGuardCard() {
  const [f, setF] = useState<Flood | null>(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => { api.get<Flood>('/settings/flood').then((r) => setF((cur) => (cur ? { ...cur, containments: r.containments } : r))).catch(() => {}); }, []);
  useEffect(() => { api.get<Flood>('/settings/flood').then(setF).catch(() => {}); }, []);
  useSocketEvent('flood_alert', load);
  useReconnected(load);
  if (!f) return null;
  const num = (k: 'perContactPerMin' | 'newPerMin' | 'containMin') => (
    <Input type="number" min={k === 'containMin' ? 1 : 0} value={f[k]} onChange={(e) => setF({ ...f, [k]: Math.max(0, Number(e.target.value) || 0) })} />
  );
  async function save() {
    setErr(''); setSaved(false);
    try { setF(await api.put<Flood>('/settings/flood', { enabled: f!.enabled, perContactPerMin: f!.perContactPerMin, newPerMin: f!.newPerMin, containMin: Math.max(1, f!.containMin), notice: f!.notice })); setSaved(true); }
    catch (e) { setErr((e as Error).message); }
  }
  return (
    <Card className="mb-4 space-y-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Proteção contra flood de atendimentos</h2>
          <p className="text-sm text-slate-500">Um cliente que dispara mensagens sem parar é contido sozinho. Se um canal recebe atendimentos novos demais, entra em contenção: só clientes cadastrados (ou com atendimento em andamento) passam; os outros recebem um aviso.</p>
        </div>
        {f.containments.length ? <Badge color="red">Em contenção</Badge> : <Badge color="green">Normal</Badge>}
      </div>
      {f.containments.map((c) => (
        <div key={c.channelId} className="flex items-center justify-between rounded border border-red-200 bg-red-50 p-3 text-sm">
          <span><strong>{c.channel}</strong> em contenção desde {new Date(c.since).toLocaleTimeString('pt-BR')} (libera sozinho em {Math.ceil(c.ttl / 60)} min)</span>
          <Button variant="secondary" onClick={async () => { await api.post('/settings/flood/release', { channelId: c.channelId }); load(); }}>Liberar agora</Button>
        </div>
      ))}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Proteção ligada</label>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Mensagens por minuto de um cliente" hint="O excesso é descartado; quem insiste é silenciado por 30 min. 0 = sem limite.">{num('perContactPerMin')}</Field>
        <Field label="Atendimentos novos por minuto num canal" hint="Acima disso o canal entra em contenção. 0 = nunca conter.">{num('newPerMin')}</Field>
        <Field label="Duração da contenção (min)" hint="Ou até você liberar.">{num('containMin')}</Field>
      </div>
      <Field label="Aviso a quem foi contido" hint="Vazio = mensagem padrão.">
        <Textarea rows={2} value={f.notice} onChange={(e) => setF({ ...f, notice: e.target.value })} />
      </Field>
      <ErrorText>{err}</ErrorText>
      <div className="flex items-center gap-3"><Button onClick={save}>Salvar</Button>{saved && <span className="text-sm text-green-600">Salvo</span>}</div>
    </Card>
  );
}
