'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { TagChip, TagPicker, useTags } from '@/components/tags';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select } from '@/components/ui';
import { api } from '@/lib/api';
import {
  CAMPAIGN_STATUS_LABEL, REPEAT_LABEL, templateBody, templateVarCount,
  type Campaign, type CampaignRepeat, type CampaignStatus, type WaTemplate,
} from '@/lib/types';

const STATUS_COLOR: Record<CampaignStatus, 'gray' | 'blue' | 'green' | 'yellow' | 'red' | 'purple'> = {
  draft: 'gray', scheduled: 'purple', running: 'blue', paused: 'yellow', done: 'green', canceled: 'red',
};

interface Preview { total: number; optOut: number; invalid: number; errors: { line: number; error: string }[]; columns: string[]; sample: Record<string, string>[] }

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');

export default function CampaignsPage() {
  const [items, setItems] = useState<Campaign[]>([]);
  const [editing, setEditing] = useState<Campaign | 'new' | null>(null);
  const [sendsOf, setSendsOf] = useState<Campaign | null>(null);
  const { all: tags } = useTags();

  const load = useCallback(() => { api.get<Campaign[]>('/campaigns').then(setItems).catch(() => {}); }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000); // acompanha o andamento dos envios
    return () => clearInterval(t);
  }, [load]);

  async function act(c: Campaign, action: 'start' | 'pause' | 'resume' | 'cancel') {
    if (action === 'cancel' && !confirm(`Cancelar a campanha "${c.name}"? Os envios pendentes não serão feitos.`)) return;
    try { await api.post(`/campaigns/${c.id}/${action}`); load(); } catch (e) { alert((e as Error).message); }
  }

  async function remove(c: Campaign) {
    if (!confirm(`Excluir a campanha "${c.name}" e o histórico de envios?`)) return;
    try { await api.del(`/campaigns/${c.id}`); load(); } catch (e) { alert((e as Error).message); }
  }

  return (
    <div className="max-w-6xl">
      <PageHeader title="Campanhas"
        description="Disparos de template do WhatsApp para clientes da base (por etiqueta) ou de uma lista CSV. Podem ser únicos ou rotinas que se repetem."
        actions={<Button onClick={() => setEditing('new')}>Nova campanha</Button>} />
      <Card>
        <ul>
          {items.map((c) => {
            const s = c.stats;
            const sent = (s.sent ?? 0) + (s.delivered ?? 0) + (s.read ?? 0);
            const done = sent + (s.failed ?? 0) + (s.skipped ?? 0);
            const pct = s.total ? Math.round((done / s.total) * 100) : 0;
            const replyTag = tags.find((t) => t.id === c.replyTagId);
            return (
              <li key={c.id} className="border-b border-slate-100 p-4 last:border-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{c.name}</span>
                      <Badge color={STATUS_COLOR[c.status]}>{CAMPAIGN_STATUS_LABEL[c.status]}</Badge>
                      <span className="text-xs text-slate-500">{REPEAT_LABEL[c.repeat]}</span>
                      {replyTag && <TagChip tag={replyTag} small />}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      Template <code>{c.template.name}</code> · {c.audience.source === 'csv' ? `lista CSV (${c.listSize ?? '…'} linhas)` : c.audience.tagIds?.length ? `clientes com ${c.audience.tagMode === 'all' ? 'todas as' : 'qualquer das'} etiquetas` : 'todos os clientes com telefone'}
                      {' · '}{c.ratePerMinute}/min
                      {c.nextRunAt && ['scheduled', 'paused'].includes(c.status) && <> · próxima: {fmt(c.nextRunAt)}</>}
                      {c.lastRunAt && <> · última: {fmt(c.lastRunAt)} (execução {c.run})</>}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1">
                    {['draft', 'done', 'canceled', 'scheduled'].includes(c.status) && <Button variant="secondary" onClick={() => act(c, 'start')}>{c.status === 'scheduled' ? 'Enviar agora' : 'Disparar'}</Button>}
                    {['running', 'scheduled'].includes(c.status) && <Button variant="ghost" onClick={() => act(c, 'pause')}>Pausar</Button>}
                    {c.status === 'paused' && <Button variant="secondary" onClick={() => act(c, 'resume')}>Retomar</Button>}
                    {!['done', 'canceled', 'draft'].includes(c.status) && <Button variant="ghost" className="text-red-600" onClick={() => act(c, 'cancel')}>Cancelar</Button>}
                    {c.run > 0 && <Button variant="ghost" onClick={() => setSendsOf(c)}>Envios</Button>}
                    {c.status !== 'running' && <Button variant="ghost" onClick={() => setEditing(c)}>Editar</Button>}
                    {c.status !== 'running' && <Button variant="ghost" className="text-red-600" onClick={() => remove(c)}>Excluir</Button>}
                  </div>
                </div>
                {c.run > 0 && (
                  <div className="mt-2">
                    <div className="h-1.5 overflow-hidden rounded-full bg-slate-100"><div className="rgb-flow h-full transition-all" style={{ width: `${pct}%` }} /></div>
                    <div className="mt-1 flex flex-wrap gap-x-4 text-xs text-slate-500">
                      <span>{s.total ?? 0} destinatários</span>
                      <span>{sent} enviados</span>
                      <span>{(s.delivered ?? 0) + (s.read ?? 0)} entregues</span>
                      <span>{s.read ?? 0} lidos</span>
                      <span className="font-medium text-brand-700">{s.replied ?? 0} responderam</span>
                      {(s.failed ?? 0) > 0 && <span className="text-red-600">{s.failed} com falha</span>}
                      {(s.skipped ?? 0) > 0 && <span>{s.skipped} pulados</span>}
                      {(s.pending ?? 0) + (s.sending ?? 0) > 0 && <span>{(s.pending ?? 0) + (s.sending ?? 0)} na fila</span>}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
          {items.length === 0 && <li className="p-8 text-center text-sm text-slate-400">Nenhuma campanha ainda.</li>}
        </ul>
      </Card>
      <p className="mt-3 text-xs text-slate-500">
        Só templates aprovados pela Meta podem ser enviados fora da janela de 24 h, e cada envio é cobrado pela Meta conforme a categoria do template.
        Clientes que respondem &quot;SAIR&quot; deixam de receber campanhas automaticamente.
      </p>
      {editing && <CampaignForm initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {sendsOf && <SendsModal campaign={sendsOf} onClose={() => setSendsOf(null)} />}
    </div>
  );
}

function toLocalInput(d: Date) {
  const off = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
}

function CampaignForm({ initial, onClose, onSaved }: { initial: Campaign | null; onClose(): void; onSaved(): void }) {
  const [channels, setChannels] = useState<{ id: string; type: string; name: string }[]>([]);
  const [templates, setTemplates] = useState<WaTemplate[]>([]);
  const [tplError, setTplError] = useState('');
  const [name, setName] = useState(initial?.name ?? '');
  const [channelId, setChannelId] = useState(initial?.channelId ?? '');
  const [tplKey, setTplKey] = useState(initial ? `${initial.template.name}|${initial.template.language}` : '');
  const [variables, setVariables] = useState<string[]>(initial?.template.variables ?? []);
  const [source, setSource] = useState<'base' | 'csv'>(initial?.audience.source ?? 'base');
  const [tagIds, setTagIds] = useState<string[]>(initial?.audience.tagIds ?? []);
  const [tagMode, setTagMode] = useState<'any' | 'all'>(initial?.audience.tagMode ?? 'any');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [saveToBase, setSaveToBase] = useState(false);
  const [when, setWhen] = useState<'now' | 'later' | 'draft'>(initial ? 'later' : 'now');
  const [startAt, setStartAt] = useState(toLocalInput(initial?.nextRunAt ? new Date(initial.nextRunAt) : new Date(Date.now() + 3600_000)));
  const [repeat, setRepeat] = useState<CampaignRepeat>(initial?.repeat ?? 'none');
  const [rate, setRate] = useState(initial?.ratePerMinute ?? 60);
  const [replyTagId, setReplyTagId] = useState(initial?.replyTagId ?? '');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const { tags: convTags } = useTags('conversation');

  useEffect(() => {
    api.get<{ id: string; type: string; name: string }[]>('/channels/active').then((l) => {
      const wa = l.filter((c) => c.type === 'whatsapp');
      setChannels(wa);
      if (!channelId && wa[0]) setChannelId(wa[0].id);
    }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!channelId) return;
    setTplError('');
    api.get<WaTemplate[]>(`/channels/${channelId}/templates`).then(setTemplates).catch((e) => { setTemplates([]); setTplError((e as Error).message); });
  }, [channelId]);

  const template = templates.find((t) => `${t.name}|${t.language}` === tplKey);
  const nVars = template ? templateVarCount(template) : 0;
  useEffect(() => { setVariables((v) => Array.from({ length: nVars }, (_, i) => v[i] ?? (i === 0 ? '{{primeiro_nome}}' : ''))); }, [nVars]);

  // Público: conta quantos receberiam (e mostra amostra) sempre que muda.
  useEffect(() => {
    if (source === 'csv' && !csv) { setPreview(null); return; }
    const t = setTimeout(() => {
      api.post<Preview>('/campaigns/preview', { audience: { source, tagIds, tagMode }, csv: source === 'csv' ? csv : undefined })
        .then(setPreview).catch((e) => { setPreview(null); setError((e as Error).message); });
    }, 300);
    return () => clearTimeout(t);
  }, [source, tagIds, tagMode, csv]);

  const fields = preview?.columns ?? ['nome', 'primeiro_nome', 'telefone', 'documento'];
  const example = useMemo(() => {
    if (!template) return '';
    const row = preview?.sample[0] ?? {};
    const vals = variables.map((v) => v.replace(/\{\{\s*([\p{L}\w]+)\s*\}\}/gu, (_, k: string) => row[k.toLowerCase()] ?? `[${k}]`));
    return templateBody(template).replace(/\{\{(\d+)\}\}/g, (_, n: string) => vals[Number(n) - 1] || `{{${n}}}`);
  }, [template, variables, preview]);

  async function save() {
    setSaving(true);
    setError('');
    try {
      const body = {
        name, channelId,
        template: template ? { name: template.name, language: template.language, variables } : undefined,
        audience: { source, tagIds: source === 'base' ? tagIds : [], tagMode },
        csv: source === 'csv' && csv ? csv : undefined,
        saveToBase: source === 'csv' && csv ? saveToBase : undefined,
        repeat, ratePerMinute: rate, replyTagId: replyTagId || null,
        ...(when === 'draft' ? { draft: true } : { startAt: when === 'now' ? null : new Date(startAt).toISOString() }),
      };
      if (initial) {
        await api.patch(`/campaigns/${initial.id}`, body);
      } else {
        await api.post('/campaigns', body);
      }
      onSaved();
    } catch (e) { setError((e as Error).message); } finally { setSaving(false); }
  }

  const ready = name.trim() && channelId && template && variables.every((v) => v.trim()) && (source === 'base' || csv || initial?.audience.source === 'csv');

  return (
    <Modal open wide title={initial ? `Editar campanha: ${initial.name}` : 'Nova campanha'} onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={save} disabled={!ready || saving}>{saving ? 'Salvando...' : when === 'now' ? 'Salvar e disparar' : when === 'later' ? 'Agendar' : 'Salvar rascunho'}</Button>
      </>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nome da campanha"><Input maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Lembrete de vencimento" autoFocus /></Field>
        <Field label="Número de WhatsApp (canal)">
          <Select value={channelId} onChange={(e) => { setChannelId(e.target.value); setTplKey(''); }}>
            {channels.length === 0 && <option value="">Nenhum canal de WhatsApp ativo</option>}
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      </div>

      <section className="space-y-2 rounded-lg border border-slate-200 p-3">
        <h3 className="text-sm font-semibold">1. Mensagem (template aprovado)</h3>
        <Select value={tplKey} onChange={(e) => setTplKey(e.target.value)} aria-label="Template">
          <option value="">Escolha o template</option>
          {templates.map((t) => <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>{t.name} ({t.language}) · {t.category}</option>)}
        </Select>
        <ErrorText>{tplError}</ErrorText>
        {template && (
          <>
            <p className="whitespace-pre-wrap rounded-md bg-slate-50 p-2 text-sm text-slate-600">{templateBody(template)}</p>
            {variables.map((v, i) => (
              <Field key={i} label={`Variável {{${i + 1}}}`}>
                <Input value={v} onChange={(e) => setVariables(variables.map((x, j) => (j === i ? e.target.value : x)))} placeholder="Texto fixo ou campo, ex.: {{nome}}" />
              </Field>
            ))}
            {nVars > 0 && (
              <p className="text-xs text-slate-500">
                Campos disponíveis: {fields.map((f) => <button key={f} type="button" className="mr-1 rounded bg-slate-100 px-1 font-mono hover:bg-brand-50" title="Copiar" onClick={() => navigator.clipboard?.writeText(`{{${f}}}`)}>{`{{${f}}}`}</button>)}
              </p>
            )}
            {example && <div className="rounded-md border border-emerald-200 bg-emerald-50 p-2 text-sm text-emerald-900"><span className="text-xs font-medium uppercase text-emerald-700">Exemplo</span><p className="whitespace-pre-wrap">{example}</p></div>}
          </>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-slate-200 p-3">
        <h3 className="text-sm font-semibold">2. Para quem</h3>
        <div className="flex gap-4 text-sm">
          <label className="flex items-center gap-1.5"><input type="radio" checked={source === 'base'} onChange={() => setSource('base')} /> Clientes da base</label>
          <label className="flex items-center gap-1.5"><input type="radio" checked={source === 'csv'} onChange={() => setSource('csv')} /> Lista de um arquivo CSV</label>
        </div>
        {source === 'base' ? (
          <>
            <TagPicker scope="customer" value={tagIds} onChange={setTagIds} />
            {tagIds.length > 1 && (
              <Select className="max-w-xs" value={tagMode} onChange={(e) => setTagMode(e.target.value as 'any' | 'all')}>
                <option value="any">Com qualquer uma das etiquetas</option>
                <option value="all">Com todas as etiquetas</option>
              </Select>
            )}
            <p className="text-xs text-slate-500">{tagIds.length ? 'Clientes com as etiquetas escolhidas' : 'Sem etiqueta escolhida: todos os clientes com telefone'}. Quem pediu para não receber campanhas fica de fora.</p>
          </>
        ) : (
          <>
            <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-slate-300 p-4 text-sm text-slate-500 hover:border-brand-400">
              <span className="font-medium text-slate-700">{fileName || (initial?.audience.source === 'csv' ? `Lista atual: ${initial.listSize ?? 0} linhas. Escolher outro arquivo...` : 'Escolher arquivo .csv')}</span>
              <input type="file" accept=".csv,text/csv,text/plain" className="sr-only" onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                if (f.size > 5_000_000) { setError('Arquivo maior que 5 MB'); return; }
                setError('');
                setFileName(f.name);
                setCsv(await f.text());
              }} />
            </label>
            <p className="text-xs text-slate-500">Precisa de uma coluna <b>telefone</b> (ou celular/whatsapp). As outras colunas viram campos para as variáveis, ex.: <code>{'{{vencimento}}'}</code>.</p>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={saveToBase} onChange={(e) => setSaveToBase(e.target.checked)} /> Também cadastrar/atualizar estes contatos na base de clientes</label>
          </>
        )}
        {preview && (
          <div className="rounded-md bg-brand-50 p-2 text-sm text-brand-900">
            <b>{preview.total}</b> destinatário(s)
            {preview.optOut > 0 && <span> · {preview.optOut} fora (pediram para sair)</span>}
            {preview.invalid > 0 && <span> · {preview.invalid} linha(s) sem telefone válido</span>}
          </div>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-slate-200 p-3">
        <h3 className="text-sm font-semibold">3. Quando</h3>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Agora</label>
          <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Agendar</label>
          <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'draft'} onChange={() => setWhen('draft')} /> Rascunho (não enviar)</label>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          {when === 'later' && <Field label="Início"><Input type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} /></Field>}
          <Field label="Repetir (rotina)">
            <Select value={repeat} onChange={(e) => setRepeat(e.target.value as CampaignRepeat)}>
              {Object.entries(REPEAT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field label="Envios por minuto" hint="Comece devagar em números novos">
            <Input type="number" min={1} max={1000} value={rate} onChange={(e) => setRate(Math.max(1, Math.min(1000, Number(e.target.value) || 1)))} />
          </Field>
        </div>
        {repeat !== 'none' && <p className="text-xs text-slate-500">A cada execução o público é montado de novo (clientes novos com as etiquetas entram automaticamente).</p>}
      </section>

      <Field label="Etiqueta do atendimento quando o cliente responder (opcional)">
        <Select value={replyTagId} onChange={(e) => setReplyTagId(e.target.value)}>
          <option value="">Nenhuma</option>
          {convTags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}

const SEND_LABEL: Record<string, string> = { pending: 'Na fila', sending: 'Enviando', sent: 'Enviado', delivered: 'Entregue', read: 'Lido', failed: 'Falhou', skipped: 'Pulado' };

function SendsModal({ campaign, onClose }: { campaign: Campaign; onClose(): void }) {
  const [status, setStatus] = useState('');
  const [data, setData] = useState<{ total: number; items: { id: string; phone: string; name: string | null; status: string; error: string | null; sentAt: string | null; repliedAt: string | null }[] }>({ total: 0, items: [] });
  useEffect(() => {
    api.get<typeof data>(`/campaigns/${campaign.id}/sends?limit=500${status ? `&status=${status}` : ''}`).then(setData).catch(() => {});
  }, [campaign.id, status]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal open wide title={`Envios: ${campaign.name} (execução ${campaign.run})`} onClose={onClose}>
      <Select className="max-w-xs" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filtrar por situação">
        <option value="">Todos ({campaign.stats.total ?? 0})</option>
        {Object.entries(SEND_LABEL).map(([k, v]) => <option key={k} value={k}>{v} ({campaign.stats[k as keyof Campaign['stats']] ?? 0})</option>)}
      </Select>
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-1">Nome</th><th>Telefone</th><th>Situação</th><th>Enviado</th><th>Respondeu</th></tr></thead>
        <tbody>
          {data.items.map((s) => (
            <tr key={s.id} className="border-t border-slate-100">
              <td className="py-1">{s.name ?? '—'}</td>
              <td className="font-mono text-xs">{s.phone}</td>
              <td title={s.error ?? undefined}>{SEND_LABEL[s.status] ?? s.status}{s.error && <span className="block text-xs text-red-600">{s.error}</span>}</td>
              <td className="text-xs text-slate-500">{fmt(s.sentAt)}</td>
              <td className="text-xs text-slate-500">{s.repliedAt ? fmt(s.repliedAt) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.total > data.items.length && <p className="text-xs text-slate-500">Mostrando {data.items.length} de {data.total}.</p>}
    </Modal>
  );
}
