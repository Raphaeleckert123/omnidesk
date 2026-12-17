'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime, timeAgo } from '@/lib/format';

interface Meta { scopes: string[]; events: string[]; openapi: string }
interface ApiKeyRow { id: string; name: string; prefix: string; scopes: string[]; allowedIps: string[]; createdBy: string | null; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
interface Hook {
  id: string; name: string; url: string; events: string[]; active: boolean; failures: number; lastStatus: number | null; lastError: string | null;
  lastDeliveryAt: string | null; createdAt: string; last7d?: Record<string, number>;
}
interface Delivery { id: string; event: string; status: string; attempts: number; lastStatus: number | null; lastError: string | null; durationMs: number | null; createdAt: string; nextAttemptAt: string | null; payload: unknown }

const SCOPE_LABEL: Record<string, string> = {
  'conversations:read': 'Ler atendimentos e mensagens', 'conversations:write': 'Responder, transferir e finalizar',
  'customers:read': 'Ler clientes', 'customers:write': 'Cadastrar e alterar clientes',
};
const EVENT_LABEL: Record<string, string> = {
  'conversation.created': 'Atendimento aberto', 'conversation.queued': 'Entrou na fila', 'conversation.assigned': 'Assumido por atendente',
  'conversation.closed': 'Finalizado', 'conversation.rated': 'Pesquisa respondida', 'message.received': 'Mensagem do cliente', 'message.sent': 'Mensagem enviada ao cliente',
};
const STATUS: Record<string, { label: string; color: 'green' | 'yellow' | 'red' | 'gray' }> = {
  done: { label: 'Entregue', color: 'green' }, pending: { label: 'Nova tentativa', color: 'yellow' }, sending: { label: 'Enviando', color: 'yellow' }, failed: { label: 'Falhou', color: 'red' },
};

export default function IntegrationsPage() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [error, setError] = useState('');
  const [newKey, setNewKey] = useState(false);
  const [hookForm, setHookForm] = useState<Partial<Hook> | null>(null);
  const [secret, setSecret] = useState<{ title: string; value: string; hint: string } | null>(null);
  const [deliveriesOf, setDeliveriesOf] = useState<Hook | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, k, h] = await Promise.all([api.get<Meta>('/integrations/meta'), api.get<ApiKeyRow[]>('/integrations/api-keys'), api.get<Hook[]>('/integrations/webhooks')]);
      setMeta(m); setKeys(k); setHooks(h);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setError('');
    try { await fn(); await load(); } catch (e) { setError((e as Error).message); }
  }
  if (!meta) return <p className="text-sm text-slate-500">{error || 'Carregando...'}</p>;

  return (
    <div className="max-w-5xl space-y-5">
      <PageHeader title="Integrações (API)"
        description="Ligue o OmniDesk ao seu CRM, ERP ou BI: chaves para a API pública e webhooks que avisam seus sistemas quando algo acontece." />
      <ErrorText>{error}</ErrorText>

      <Card className="space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">Chaves da API</h2>
            <p className="text-sm text-slate-500">Cada sistema com a sua chave e só as permissões de que precisa. A chave aparece uma única vez.</p>
          </div>
          <Button onClick={() => setNewKey(true)}>Nova chave</Button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr><th className="py-2 pr-3">Nome</th><th className="py-2 pr-3">Chave</th><th className="py-2 pr-3">Permissões</th><th className="py-2 pr-3">Último uso</th><th /></tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id} className="border-b border-slate-100 last:border-0">
                  <td className="py-2 pr-3 font-medium">{k.name}{k.revokedAt && <span className="ml-2"><Badge color="red">revogada</Badge></span>}
                    <div className="text-xs font-normal text-slate-500">por {k.createdBy ?? '—'} em {dateTime(k.createdAt)}{k.allowedIps.length ? ` · só de ${k.allowedIps.join(', ')}` : ''}</div></td>
                  <td className="py-2 pr-3 font-mono text-xs text-slate-600">{k.prefix}…</td>
                  <td className="py-2 pr-3"><div className="flex flex-wrap gap-1">{k.scopes.map((s) => <Badge key={s} color={s.endsWith(':write') ? 'yellow' : 'blue'}>{s}</Badge>)}</div></td>
                  <td className="py-2 pr-3 text-xs text-slate-500">{k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'nunca'}</td>
                  <td className="py-2 text-right">
                    {!k.revokedAt && <Button variant="ghost" className="text-xs" onClick={() => confirm(`Revogar a chave "${k.name}"? Os sistemas que a usam param de funcionar na hora.`) && act(() => api.del(`/integrations/api-keys/${k.id}`))}>Revogar</Button>}
                  </td>
                </tr>
              ))}
              {!keys.length && <tr><td colSpan={5} className="py-6 text-center text-slate-400">Nenhuma chave ainda.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">Webhooks</h2>
            <p className="text-sm text-slate-500">O OmniDesk envia um POST assinado (HMAC-SHA256) ao seu endereço a cada evento escolhido e tenta de novo se ele não responder.</p>
          </div>
          <Button onClick={() => setHookForm({ name: '', url: 'https://', events: ['conversation.closed'], active: true })}>Novo webhook</Button>
        </div>
        <ul className="divide-y divide-slate-100">
          {hooks.map((h) => (
            <li key={h.id} className="space-y-1.5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{h.name}</span>
                {h.active ? <Badge color="green">Ligado</Badge> : <Badge>Desligado</Badge>}
                {h.failures > 0 && <Badge color="red">{h.failures} falha(s) seguida(s)</Badge>}
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate-500">{h.url}</span>
              </div>
              <div className="flex flex-wrap gap-1">{h.events.map((e) => <Badge key={e} color="purple">{EVENT_LABEL[e] ?? e}</Badge>)}</div>
              <div className="text-xs text-slate-500">
                {h.lastDeliveryAt ? <>Última entrega {timeAgo(h.lastDeliveryAt)}: {h.lastError ? <span className="text-red-600">{h.lastError}</span> : `HTTP ${h.lastStatus}`}</> : 'Nenhuma entrega ainda'}
                {h.last7d && Object.keys(h.last7d).length > 0 && <> · 7 dias: {h.last7d.done ?? 0} entregue(s), {h.last7d.failed ?? 0} falha(s){h.last7d.pending ? `, ${h.last7d.pending} aguardando` : ''}</>}
              </div>
              <div className="flex flex-wrap gap-1">
                <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => act(() => api.post(`/integrations/webhooks/${h.id}/test`)).then(() => setTimeout(() => void load(), 1500))}>Testar</Button>
                <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => setDeliveriesOf(h)}>Entregas</Button>
                <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => setHookForm(h)}>Editar</Button>
                <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => act(() => api.patch(`/integrations/webhooks/${h.id}`, { active: !h.active }))}>{h.active ? 'Desligar' : 'Ligar'}</Button>
                <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => confirm('Gerar um segredo novo? O atual para de valer na hora.') && act(async () => {
                  const r = await api.post<{ secret: string }>(`/integrations/webhooks/${h.id}/secret`);
                  setSecret({ title: 'Segredo novo do webhook', value: r.secret, hint: 'Atualize no seu sistema: as próximas entregas já usam este segredo.' });
                })}>Novo segredo</Button>
                <button className="rounded-lg px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50" onClick={() => confirm(`Excluir o webhook "${h.name}"?`) && act(() => api.del(`/integrations/webhooks/${h.id}`))}>Excluir</button>
              </div>
            </li>
          ))}
          {!hooks.length && <li className="py-6 text-center text-sm text-slate-400">Nenhum webhook ainda.</li>}
        </ul>
      </Card>

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Documentação</h2>
        <p className="text-sm text-slate-600">
          Especificação OpenAPI 3.1 em <a className="font-mono text-brand-600 underline" href={meta.openapi} target="_blank" rel="noreferrer">{meta.openapi}</a> — importe no
          Postman, Insomnia ou Swagger Editor. A API segue a mesma regra de rede do painel (rede da empresa ou VPN).
        </p>
        <pre className="overflow-x-auto rounded-lg bg-[#0f172a] p-3 text-xs leading-relaxed text-[#e2e8f0] ring-1 ring-white/10">{`# Atendimentos finalizados desde ontem
curl -H "Authorization: Bearer odk_..." \\
  "${typeof window !== 'undefined' ? window.location.origin : ''}/api/v1/conversations?status=closed&updatedSince=2026-01-01T00:00:00Z"

// Conferir a assinatura do webhook (Node.js)
const [, t, v1] = req.headers['x-omnidesk-signature'].match(/^t=(\\d+),v1=(\\w+)$/);
const esperado = crypto.createHmac('sha256', SEGREDO).update(\`\${t}.\${corpoBruto}\`).digest('hex');
const valido = crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(esperado)) && Date.now() / 1000 - t < 300;`}</pre>
      </Card>

      {newKey && <NewKeyModal scopes={meta.scopes} onClose={() => setNewKey(false)} onCreated={(k) => { setNewKey(false); setSecret({ title: `Chave "${k.name}" criada`, value: k.key, hint: 'Copie e guarde em local seguro (cofre de senhas, variável de ambiente). Ela não será mostrada de novo.' }); void load(); }} />}
      {hookForm && <HookModal initial={hookForm} events={meta.events} onClose={() => setHookForm(null)}
        onSaved={(s) => { setHookForm(null); if (s) setSecret({ title: 'Webhook criado', value: s, hint: 'Use este segredo para conferir a assinatura (X-OmniDesk-Signature). Ele não será mostrado de novo.' }); void load(); }} />}
      {secret && <SecretModal {...secret} onClose={() => setSecret(null)} />}
      {deliveriesOf && <DeliveriesModal hook={deliveriesOf} onClose={() => { setDeliveriesOf(null); void load(); }} />}
    </div>
  );
}

function NewKeyModal({ scopes, onClose, onCreated }: { scopes: string[]; onClose(): void; onCreated(k: { name: string; key: string }): void }) {
  const [name, setName] = useState('');
  const [sel, setSel] = useState<string[]>(['conversations:read']);
  const [ips, setIps] = useState('');
  const [error, setError] = useState('');
  async function save() {
    setError('');
    try {
      const r = await api.post<{ name: string; key: string }>('/integrations/api-keys', { name, scopes: sel, allowedIps: ips.split(/[\s,]+/).filter(Boolean) });
      onCreated(r);
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <Modal open title="Nova chave da API" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button disabled={!name.trim() || !sel.length} onClick={save}>Criar chave</Button></>}>
      <Field label="Nome (qual sistema vai usar)"><Input value={name} maxLength={80} placeholder="Ex.: ERP, CRM, Power BI" onChange={(e) => setName(e.target.value)} /></Field>
      <div>
        <div className="mb-1 text-sm font-medium text-slate-700">Permissões</div>
        {scopes.map((s) => (
          <label key={s} className="flex items-center gap-2 py-0.5 text-sm">
            <input type="checkbox" checked={sel.includes(s)} onChange={(e) => setSel(e.target.checked ? [...sel, s] : sel.filter((x) => x !== s))} />
            {SCOPE_LABEL[s] ?? s} <span className="font-mono text-xs text-slate-400">{s}</span>
          </label>
        ))}
      </div>
      <Field label="Só destes IPs (opcional)" hint="IPs ou faixas separados por espaço ou vírgula, ex.: 10.0.0.15 192.168.1.0/24. Vazio = qualquer IP da rede permitida do painel.">
        <Textarea rows={2} value={ips} onChange={(e) => setIps(e.target.value)} />
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}

function HookModal({ initial, events, onClose, onSaved }: { initial: Partial<Hook>; events: string[]; onClose(): void; onSaved(secret?: string): void }) {
  const [f, setF] = useState({ name: initial.name ?? '', url: initial.url ?? '', events: initial.events ?? [] });
  const [error, setError] = useState('');
  async function save() {
    setError('');
    try {
      if (initial.id) { await api.patch(`/integrations/webhooks/${initial.id}`, f); onSaved(); }
      else onSaved((await api.post<{ secret: string }>('/integrations/webhooks', f)).secret);
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <Modal open wide title={initial.id ? 'Editar webhook' : 'Novo webhook'} onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button disabled={!f.name.trim() || !f.events.length} onClick={save}>Salvar</Button></>}>
      <Field label="Nome"><Input value={f.name} maxLength={80} placeholder="Ex.: CRM" onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="Endereço (URL)" hint="https://. Endereços internos (http) só se o host estiver em FLOW_HTTP_ALLOWED_HOSTS no servidor.">
        <Input value={f.url} maxLength={500} onChange={(e) => setF({ ...f, url: e.target.value })} />
      </Field>
      <div>
        <div className="mb-1 text-sm font-medium text-slate-700">Eventos</div>
        <div className="grid gap-x-4 sm:grid-cols-2">
          {events.map((e) => (
            <label key={e} className="flex items-start gap-2 py-1 text-sm">
              <input type="checkbox" className="mt-1" checked={f.events.includes(e)} onChange={(ev) => setF({ ...f, events: ev.target.checked ? [...f.events, e] : f.events.filter((x) => x !== e) })} />
              <span>{EVENT_LABEL[e] ?? e}<span className="block font-mono text-[11px] text-slate-400">{e}</span></span>
            </label>
          ))}
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}

function SecretModal({ title, value, hint, onClose }: { title: string; value: string; hint: string; onClose(): void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal open title={title} onClose={onClose} footer={<Button onClick={onClose}>Já guardei</Button>}>
      <p className="text-sm text-slate-600">{hint}</p>
      <div className="flex gap-2">
        <Input readOnly value={value} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <Button variant="secondary" onClick={async () => { await navigator.clipboard.writeText(value).catch(() => undefined); setCopied(true); }}>{copied ? 'Copiado ✓' : 'Copiar'}</Button>
      </div>
    </Modal>
  );
}

function DeliveriesModal({ hook, onClose }: { hook: Hook; onClose(): void }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => api.get<Delivery[]>(`/integrations/webhooks/${hook.id}/deliveries`).then(setRows).catch(() => setRows([])), [hook.id]);
  useEffect(() => { void load(); }, [load]);
  return (
    <Modal open wide title={`Entregas — ${hook.name}`} onClose={onClose} footer={<><Button variant="secondary" onClick={() => void load()}>Atualizar</Button><Button onClick={onClose}>Fechar</Button></>}>
      {!rows ? <p className="text-sm text-slate-500">Carregando...</p> : !rows.length ? <p className="text-sm text-slate-500">Nenhuma entrega nos últimos dias.</p> : (
        <ul className="max-h-[60vh] divide-y divide-slate-100 overflow-y-auto text-sm">
          {rows.map((d) => (
            <li key={d.id} className="py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge color={STATUS[d.status]?.color ?? 'gray'}>{STATUS[d.status]?.label ?? d.status}</Badge>
                <span className="font-mono text-xs">{d.event}</span>
                <span className="text-xs text-slate-500">{dateTime(d.createdAt)} · {d.attempts} tentativa(s){d.lastStatus ? ` · HTTP ${d.lastStatus}` : ''}{d.durationMs != null ? ` · ${d.durationMs} ms` : ''}</span>
                {d.lastError && <span className="text-xs text-red-600">{d.lastError}</span>}
                <span className="flex-1" />
                <button className="text-xs text-brand-600 hover:underline" onClick={() => setOpen(open === d.id ? null : d.id)}>{open === d.id ? 'ocultar' : 'conteúdo'}</button>
                {d.status !== 'sending' && <button className="text-xs text-brand-600 hover:underline" onClick={() => api.post(`/integrations/webhooks/${hook.id}/deliveries/${d.id}/retry`).then(() => setTimeout(() => void load(), 1200))}>reenviar</button>}
              </div>
              {open === d.id && <pre className="mt-1 max-h-64 overflow-auto rounded bg-slate-50 p-2 text-[11px] text-slate-700">{JSON.stringify(d.payload, null, 2)}</pre>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
