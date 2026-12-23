'use client';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { useReconnected, useSocketEvent } from '@/lib/socket';

export interface AiBreakerStatus {
  active: boolean; auto: boolean; queueAbove: number; recoverBelow: number; tokensPerHour: number; turnsPer10Min: number; cooldownMin: number; message: string;
  queued: number; tokensLastHour: number; state?: { active: boolean; source: 'manual' | 'queue' | 'tokens'; since: string };
}

const WHY = { manual: 'ligado por um supervisor', queue: 'fila grande', tokens: 'consumo de tokens' } as const;

/** Estado do disjuntor da IA, atualizado em tempo real. */
export function useAiBreaker() {
  const [st, setSt] = useState<AiBreakerStatus | null>(null);
  const load = useCallback(() => { api.get<AiBreakerStatus>('/ai/breaker').then(setSt).catch(() => {}); }, []);
  useEffect(load, [load]);
  useSocketEvent('ai_breaker', load);
  useReconnected(load);
  return { st, load, setSt };
}

/** Faixa para quem atende: a IA está desligada (incidente ou consumo) e os clientes chegam direto à fila. */
export function AiBreakerBanner({ canReset }: { canReset: boolean }) {
  const { st, setSt } = useAiBreaker();
  if (!st?.active) return null;
  return (
    <div role="status" className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between gap-3 bg-amber-500 px-4 py-2 text-sm text-black shadow">
      <span><strong>IA desligada</strong> ({st.state ? WHY[st.state.source] : 'incidente'}): os clientes recebem um aviso e vêm direto para a fila de atendimento.</span>
      {canReset && <button className="rounded bg-black/15 px-2 py-0.5 hover:bg-black/25" onClick={async () => setSt(await api.post<AiBreakerStatus>('/ai/breaker/reset', {}))}>Religar a IA</button>}
    </div>
  );
}

/** Configuração do disjuntor (administrador): botão de incidente e gatilhos automáticos. */
export function AiBreakerCard() {
  const { st, setSt } = useAiBreaker();
  const [f, setF] = useState<AiBreakerStatus | null>(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (st && !f) setF(st); }, [st, f]);
  if (!st || !f) return null;
  const num = (k: 'queueAbove' | 'recoverBelow' | 'tokensPerHour' | 'turnsPer10Min' | 'cooldownMin') => (
    <Input type="number" min={0} value={f[k]} onChange={(e) => setF({ ...f, [k]: Math.max(0, Number(e.target.value) || 0) })} />
  );
  async function save() {
    setErr(''); setSaved(false);
    try { setSt(await api.put<AiBreakerStatus>('/ai/breaker', { auto: f!.auto, queueAbove: f!.queueAbove, recoverBelow: f!.recoverBelow, tokensPerHour: f!.tokensPerHour, turnsPer10Min: f!.turnsPer10Min, cooldownMin: Math.max(1, f!.cooldownMin), message: f!.message })); setSaved(true); }
    catch (e) { setErr((e as Error).message); }
  }
  return (
    <Card className="space-y-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Disjuntor da IA (incidente e custo)</h2>
          <p className="text-sm text-slate-500">Em falha em massa (ex.: rompimento de fibra) ou consumo disparado, a IA para de atender: o cliente recebe um aviso e vai direto para a fila de atendentes. Volta ao normal sozinha ou por botão.</p>
        </div>
        {st.active ? <Badge color="red">IA desligada</Badge> : <Badge color="green">Normal</Badge>}
      </div>
      <p className="text-sm text-slate-600">Agora: {st.queued} na fila · {st.tokensLastHour.toLocaleString('pt-BR')} tokens na última hora.</p>
      <div className="flex gap-2">
        {st.active
          ? <Button onClick={async () => setSt(await api.post<AiBreakerStatus>('/ai/breaker/reset', {}))}>Religar a IA</Button>
          : <Button variant="danger" onClick={async () => { if (confirm('Desligar a IA agora? Os clientes passam a ir direto para a fila de atendentes.')) setSt(await api.post<AiBreakerStatus>('/ai/breaker/trip', {})); }}>Desligar a IA (incidente)</Button>}
      </div>
      <Field label="Aviso enviado ao cliente enquanto a IA está desligada">
        <Textarea rows={2} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} />
      </Field>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.auto} onChange={(e) => setF({ ...f, auto: e.target.checked })} /> Gatilhos automáticos (desliga e religa sozinho)</label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Desligar com fila de" hint="Clientes aguardando atendente. 0 = não usar.">{num('queueAbove')}</Field>
        <Field label="Religar com fila de até" hint="Mantida por todo o período de calma.">{num('recoverBelow')}</Field>
        <Field label="Teto de tokens por hora" hint="Passou disso, a IA desliga (protege o custo). 0 = não usar.">{num('tokensPerHour')}</Field>
        <Field label="Período de calma (minutos)" hint="Antes de religar sozinho.">{num('cooldownMin')}</Field>
        <Field label="Respostas da IA por conversa em 10 min" hint="Corta laços e abuso; depois vai para um atendente. 0 = sem limite.">{num('turnsPer10Min')}</Field>
      </div>
      <ErrorText>{err}</ErrorText>
      <div className="flex items-center gap-3"><Button onClick={save}>Salvar</Button>{saved && <span className="text-sm text-green-600">Salvo</span>}</div>
    </Card>
  );
}
