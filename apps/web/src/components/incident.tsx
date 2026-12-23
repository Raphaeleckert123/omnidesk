'use client';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { useReconnected, useSocketEvent } from '@/lib/socket';

interface Incident { id: string; title: string; message: string; expectedAt: string | null; source: 'manual' | 'queue'; startedAt: string; resolvedAt?: string | null; notified?: number; notifyFailed?: number }
interface Status {
  config: { autoQueueAbove: number; recoverBelow: number; cooldownMin: number; defaultMessage: string; resolutionMessage: string };
  active: Incident | null; subscribers: number; queued: number; history: Incident[];
}

const fmt = (iso: string) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
/** Valor do <input type="datetime-local"> (horário local) a partir de uma data ISO. */
const toLocalInput = (iso: string | null) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

function useIncident() {
  const [st, setSt] = useState<Status | null>(null);
  const load = useCallback(() => { api.get<Status>('/incidents').then(setSt).catch(() => {}); }, []);
  useEffect(load, [load]);
  useSocketEvent('incident', load);
  useReconnected(load);
  return { st, setSt, load };
}

/** Faixa para todos os atendentes enquanto há incidente em massa. */
export function IncidentBanner() {
  const { st } = useIncident();
  const inc = st?.active;
  if (!inc) return null;
  return (
    <div role="status" className="fixed inset-x-0 bottom-8 z-40 flex items-center justify-between gap-3 bg-red-600 px-4 py-2 text-sm text-white shadow">
      <span><strong>Incidente em andamento:</strong> {inc.title}{inc.expectedAt ? ` · previsão ${fmt(inc.expectedAt)}` : ''}. Quem escreve recebe o aviso e não entra na fila (a menos que peça um atendente).</span>
      <a className="rounded bg-black/20 px-2 py-0.5 hover:bg-black/30" href="/admin/channels">Detalhes</a>
    </div>
  );
}

/** Modo incidente: abrir, atualizar a previsão e encerrar; gatilho automático pela fila (supervisor/administrador). */
export function IncidentCard({ isAdmin }: { isAdmin: boolean }) {
  const { st, setSt } = useIncident();
  const [form, setForm] = useState({ title: '', message: '', expectedAt: '' });
  const [cfg, setCfg] = useState<Status['config'] | null>(null);
  const [resolution, setResolution] = useState('');
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (st && !cfg) setCfg(st.config); }, [st, cfg]);
  useEffect(() => { if (st?.active) setForm({ title: st.active.title, message: st.active.message, expectedAt: toLocalInput(st.active.expectedAt) }); }, [st?.active?.id, st?.active?.expectedAt]);
  if (!st || !cfg) return null;
  const inc = st.active;
  const run = async (fn: () => Promise<Status>) => { setErr(''); setSaved(false); try { setSt(await fn()); setSaved(true); } catch (e) { setErr((e as Error).message); } };
  const num = (k: 'autoQueueAbove' | 'recoverBelow' | 'cooldownMin') => (
    <Input type="number" min={k === 'cooldownMin' ? 1 : 0} value={cfg[k]} onChange={(e) => setCfg({ ...cfg, [k]: Math.max(0, Number(e.target.value) || 0) })} />
  );
  return (
    <Card className="mb-4 space-y-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Modo incidente</h2>
          <p className="text-sm text-slate-500">Numa falha em massa (ex.: rompimento de fibra), quem escreve recebe um aviso com a previsão de normalização, sem abrir atendimento. Pode pedir para ser avisado quando normalizar, ou falar com um atendente mesmo assim. Quem já está em atendimento continua normalmente.</p>
        </div>
        {inc ? <Badge color="red">Incidente ativo</Badge> : <Badge color="green">Normal</Badge>}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Título (interno)"><Input value={form.title} maxLength={120} placeholder="Rompimento de fibra na região central" onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
        <Field label="Previsão de normalização"><Input type="datetime-local" value={form.expectedAt} onChange={(e) => setForm({ ...form, expectedAt: e.target.value })} /></Field>
      </div>
      <Field label="Mensagem para os clientes" hint="A previsão e as opções (1 = avisar, 2 = atendente) são acrescentadas sozinhas.">
        <Textarea rows={2} maxLength={600} value={form.message} placeholder={cfg.defaultMessage} onChange={(e) => setForm({ ...form, message: e.target.value })} />
      </Field>

      {inc ? (
        <>
          <p className="text-sm text-slate-600">Aberto em {fmt(inc.startedAt)} ({inc.source === 'queue' ? 'automático, pela fila' : 'manual'}) · {st.subscribers} cliente(s) pediram aviso · fila agora: {st.queued}</p>
          <Field label="Mensagem de normalização (opcional)"><Textarea rows={2} maxLength={600} value={resolution} placeholder={cfg.resolutionMessage} onChange={(e) => setResolution(e.target.value)} /></Field>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => run(() => api.patch<Status>('/incidents', { title: form.title, message: form.message, expectedAt: fromLocalInput(form.expectedAt) }))}>Atualizar previsão e mensagem</Button>
            <Button onClick={() => run(() => api.post<Status>('/incidents/resolve', { message: resolution }))}>Encerrar e avisar quem pediu</Button>
          </div>
        </>
      ) : (
        <Button disabled={form.title.trim().length < 2} onClick={() => run(() => api.post<Status>('/incidents', { title: form.title, message: form.message || undefined, expectedAt: fromLocalInput(form.expectedAt) ?? undefined }))}>Abrir incidente agora</Button>
      )}
      <ErrorText>{err}</ErrorText>

      {isAdmin && (
        <div className="space-y-3 border-t pt-4">
          <h3 className="text-sm font-medium">Abrir e encerrar sozinho pela fila</h3>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Abrir com a fila em" hint="0 = só pelo botão"><>{num('autoQueueAbove')}</></Field>
            <Field label="Encerrar com a fila em até"><>{num('recoverBelow')}</></Field>
            <Field label="Minutos de calma"><>{num('cooldownMin')}</></Field>
          </div>
          <Field label="Mensagem padrão do aviso"><Textarea rows={2} maxLength={600} value={cfg.defaultMessage} onChange={(e) => setCfg({ ...cfg, defaultMessage: e.target.value })} /></Field>
          <Field label="Mensagem padrão de normalização"><Textarea rows={2} maxLength={600} value={cfg.resolutionMessage} onChange={(e) => setCfg({ ...cfg, resolutionMessage: e.target.value })} /></Field>
          <Button variant="secondary" onClick={() => run(() => api.put<Status>('/incidents/config', { ...cfg, cooldownMin: Math.max(1, cfg.cooldownMin) }))}>Salvar configuração</Button>
        </div>
      )}
      {saved && <p className="text-sm text-green-700">Salvo.</p>}

      {st.history.length > 0 && (
        <div className="border-t pt-3 text-sm text-slate-600">
          <h3 className="mb-1 font-medium text-slate-800">Últimos incidentes</h3>
          <ul className="space-y-1">
            {st.history.map((h) => (
              <li key={h.id}>{h.title} — {fmt(h.startedAt)}{h.resolvedAt ? ` a ${fmt(h.resolvedAt)}` : ''} · {h.notified ?? 0} avisado(s){h.notifyFailed ? `, ${h.notifyFailed} sem entrega` : ''}</li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
