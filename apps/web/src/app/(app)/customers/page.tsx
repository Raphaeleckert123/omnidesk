'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import { TagList, TagPicker, useTags } from '@/components/tags';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select } from '@/components/ui';
import { CustomerForm, formatPhone } from '@/components/customer-form';
import { PrivacyActions } from '@/components/privacy';
import { api } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { useAuth } from '@/lib/auth';
import { CHANNEL_LABEL as BASE_CHANNEL_LABEL, type Customer, type CustomFieldDef, type TimelineEvent } from '@/lib/types';

const PAGE = 50;
const CHANNEL_LABEL: Record<string, string> = { ...BASE_CHANNEL_LABEL, webchat: 'Chat do site' };


export default function CustomersPage() {
  const { user } = useAuth();
  const canManage = user?.role === 'admin' || user?.role === 'supervisor';
  const { tags } = useTags('customer');
  const [q, setQ] = useState('');
  const [tagId, setTagId] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; items: Customer[] }>({ total: 0, items: [] });
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<Partial<Customer> | null>(null);
  const [detail, setDetail] = useState<Customer | null>(null);
  const [importing, setImporting] = useState(false);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [dupsOpen, setDupsOpen] = useState(false);
  const [defs, setDefs] = useState<CustomFieldDef[]>([]);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const can = (p: string) => !!user?.permissions?.includes(p);
  useEffect(() => { api.get<CustomFieldDef[]>('/customers/fields').then(setDefs).catch(() => {}); }, [fieldsOpen]);
  const open = (id: string) => { api.get<Customer>(`/customers/${id}`).then(setDetail); api.get<TimelineEvent[]>(`/customers/${id}/timeline`).then(setTimeline).catch(() => setTimeline([])); };

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (q.trim()) params.set('q', q.trim());
    if (tagId) params.set('tagId', tagId);
    try { setData(await api.get(`/customers?${params}`)); } finally { setLoading(false); }
  }, [q, tagId, offset]);
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);

  return (
    <div className="max-w-6xl">
      <PageHeader title="Clientes" description="Cadastro com nome, documento (CPF/CNPJ) e telefone. Quem volta é reconhecido pelo telefone ou pelo documento informado no chatbot e na URA."
        actions={<>
          {can('customers.fields') && <Button variant="secondary" onClick={() => setFieldsOpen(true)}>Campos</Button>}
          {can('customers.merge') && <Button variant="secondary" onClick={() => setDupsOpen(true)}>Duplicados</Button>}
          {can('customers.export') && <Button variant="secondary" onClick={() => void downloadFile('/customers/export', 'clientes.csv')}>Exportar CSV</Button>}
          {canManage && <Button variant="secondary" onClick={() => setImporting(true)}>Importar CSV</Button>}
          <Button onClick={() => setForm({ name: '', document: '', phone: '', tagIds: [], optOut: false })}>Novo cliente</Button>
        </>} />

      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="max-w-sm" placeholder="Buscar por nome, CPF/CNPJ ou telefone" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} />
        <Select className="max-w-xs" value={tagId} onChange={(e) => { setTagId(e.target.value); setOffset(0); }} aria-label="Filtrar por etiqueta">
          <option value="">Todas as etiquetas</option>
          {tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </div>

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr><th className="px-4 py-2.5">Nome</th><th className="px-4 py-2.5">Documento</th><th className="px-4 py-2.5">Telefone</th><th className="px-4 py-2.5">Etiquetas</th><th className="px-4 py-2.5 text-right">Atendimentos</th><th /></tr>
            </thead>
            <tbody>
              {data.items.map((c) => (
                <tr key={c.id} className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50" onClick={() => open(c.id)}>
                  <td className="px-4 py-2.5 font-medium">{c.name}{c.optOut && <span className="ml-2"><Badge color="yellow">sem campanhas</Badge></span>}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-slate-600">{c.document ?? <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2.5 text-slate-600">{formatPhone(c.phone) || <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2.5"><TagList ids={c.tagIds} tags={tags} small /></td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{c.conversations ?? 0}</td>
                  <td className="px-4 py-2.5 text-right">
                    <Button variant="ghost" onClick={(e) => { e.stopPropagation(); setForm(c); }}>Editar</Button>
                  </td>
                </tr>
              ))}
              {!loading && data.items.length === 0 && (
                <tr><td colSpan={6} className="p-8 text-center text-slate-400">{q || tagId ? 'Nenhum cliente encontrado.' : 'Nenhum cliente cadastrado ainda.'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {data.total > PAGE && (
          <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2 text-sm text-slate-500">
            <span>{offset + 1}–{Math.min(offset + PAGE, data.total)} de {data.total}</span>
            <div className="flex gap-1">
              <Button variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Anterior</Button>
              <Button variant="ghost" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Próxima</Button>
            </div>
          </div>
        )}
      </Card>

      {form && <CustomerForm initial={form} onClose={() => setForm(null)} onSaved={() => { setForm(null); void load(); }} canDelete={user?.role === 'admin'} />}
      {detail && (
        <Modal open title={detail.name} onClose={() => setDetail(null)}
          footer={<><Button variant="secondary" onClick={() => setDetail(null)}>Fechar</Button><Button onClick={() => { setForm(detail); setDetail(null); }}>Editar</Button></>}>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-slate-500">Documento</dt><dd className="font-mono">{detail.document ?? '—'}</dd>
            <dt className="text-slate-500">Telefone</dt><dd>{formatPhone(detail.phone) || '—'}</dd>
            <dt className="text-slate-500">Etiquetas</dt><dd><TagList ids={detail.tagIds} tags={tags} /> {!detail.tagIds.length && '—'}</dd>
            <dt className="text-slate-500">Atendimentos</dt><dd>{detail.conversations ?? 0}{detail.lastConversationAt && <span className="text-slate-500"> · último em {new Date(detail.lastConversationAt).toLocaleString('pt-BR')}</span>}</dd>
            {defs.filter((d) => detail.customFields?.[d.key] !== undefined).map((d) => <Fragment key={d.key}><dt className="text-slate-500">{d.label}</dt><dd>{String(detail.customFields![d.key])}</dd></Fragment>)}
            <dt className="text-slate-500">Campanhas</dt><dd>{detail.optOut ? 'Não recebe (pediu para sair)' : 'Recebe'}</dd>
          </dl>
          <div>
            <h3 className="mb-1 text-sm font-semibold">Contatos vinculados</h3>
            {detail.contacts?.length ? (
              <ul className="space-y-1 text-sm">
                {detail.contacts.map((ct) => <li key={ct.id} className="flex justify-between gap-2"><span>{ct.name}</span><span className="text-slate-500">{CHANNEL_LABEL[ct.channelType] ?? ct.channelType} {ct.phone ? `· ${formatPhone(ct.phone)}` : ct.email ? `· ${ct.email}` : ''}</span></li>)}
              </ul>
            ) : <p className="text-sm text-slate-500">Nenhum ainda: o vínculo acontece quando o cliente entra em contato e é reconhecido.</p>}
          </div>
          <div>
            <h3 className="mb-1 text-sm font-semibold">Linha do tempo</h3>
            {timeline.length ? (
              <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
                {timeline.map((e, i) => (
                  <li key={i} className="flex justify-between gap-2">
                    <span>{e.type === 'conversation' ? `Atendimento #${e.number} · ${CHANNEL_LABEL[e.channelType] ?? e.channelType} · ${e.status === 'closed' ? 'encerrado' : 'em andamento'}` : RECORD_LABEL[e.action] ?? e.action}</span>
                    <span className="shrink-0 text-slate-500">{new Date(e.at).toLocaleString('pt-BR')}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-slate-500">Sem histórico ainda.</p>}
          </div>
          {user?.role === 'admin' && <PrivacyActions subject={{ customerId: detail.id }} name={detail.name} onDone={() => { setDetail(null); void load(); }} />}
        </Modal>
      )}
      {fieldsOpen && <FieldsModal onClose={() => setFieldsOpen(false)} />}
      {dupsOpen && <DuplicatesModal onClose={() => setDupsOpen(false)} onDone={() => void load()} />}
      {importing && <ImportModal onClose={() => setImporting(false)} onDone={() => void load()} />}
    </div>
  );
}

function ImportModal({ onClose, onDone }: { onClose(): void; onDone(): void }) {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [result, setResult] = useState<{ created: number; updated: number; errors: { line: number; error: string }[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    setError('');
    try {
      setResult(await api.post('/customers/import', { csv, tagIds }));
      onDone();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <Modal open title="Importar clientes (CSV)" onClose={onClose}
      footer={result ? <Button onClick={onClose}>Fechar</Button> : <><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={run} disabled={!csv || busy}>{busy ? 'Importando...' : 'Importar'}</Button></>}>
      {!result ? (
        <>
          <p className="text-sm text-slate-600">
            Planilha salva como CSV (separada por ; ou ,) com cabeçalho. Colunas reconhecidas: <b>nome</b>, <b>cpf</b>/<b>cnpj</b>/<b>documento</b> e <b>telefone</b>/<b>celular</b>/<b>whatsapp</b>.
            Clientes que já existem (mesmo documento, ou mesmo telefone sem documento) são atualizados.
          </p>
          <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-slate-300 p-6 text-sm text-slate-500 hover:border-brand-400">
            <span className="font-medium text-slate-700">{fileName || 'Escolher arquivo .csv'}</span>
            <span>até 20 mil linhas</span>
            <input type="file" accept=".csv,text/csv,text/plain" className="sr-only" onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              if (f.size > 3_000_000) { setError('Arquivo maior que 3 MB'); return; }
              setFileName(f.name);
              setCsv(await f.text());
            }} />
          </label>
          <Field label="Aplicar etiquetas a todos os importados (opcional)"><TagPicker scope="customer" value={tagIds} onChange={setTagIds} /></Field>
          <ErrorText>{error}</ErrorText>
        </>
      ) : (
        <div className="space-y-2 text-sm">
          <p><b>{result.created}</b> cliente(s) criado(s) e <b>{result.updated}</b> atualizado(s).</p>
          {result.errors.length > 0 && (
            <div>
              <p className="font-medium text-amber-700">{result.errors.length} linha(s) ignorada(s):</p>
              <ul className="max-h-40 overflow-y-auto text-xs text-slate-600">{result.errors.map((e) => <li key={e.line}>Linha {e.line}: {e.error}</li>)}</ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

const RECORD_LABEL: Record<string, string> = {
  'customer.create': 'Cadastro criado', 'customer.update': 'Cadastro alterado', 'customer.merge': 'Cadastros mesclados',
  'customer.link': 'Vinculado a um atendimento', 'customer.unlink': 'Desvinculado de um atendimento',
};

function FieldsModal({ onClose }: { onClose(): void }) {
  const [defs, setDefs] = useState<CustomFieldDef[]>([]);
  const [label, setLabel] = useState('');
  const [type, setType] = useState<CustomFieldDef['type']>('text');
  const [options, setOptions] = useState('');
  const [error, setError] = useState('');
  const load = () => api.get<CustomFieldDef[]>('/customers/fields').then(setDefs);
  useEffect(() => { void load(); }, []);
  async function add() {
    setError('');
    try {
      await api.post('/customers/fields', { label, type, ...(type === 'select' ? { options: options.split(',').map((o) => o.trim()).filter(Boolean) } : {}) });
      setLabel(''); setOptions(''); await load();
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <Modal open title="Campos personalizados" onClose={onClose} footer={<Button variant="secondary" onClick={onClose}>Fechar</Button>}>
      <ul className="space-y-1 text-sm">
        {defs.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-2">
            <span>{d.label} <span className="text-slate-500">· {({ text: 'texto', number: 'número', date: 'data', select: 'lista' })[d.type]}{d.type === 'select' ? `: ${d.options.join(', ')}` : ''}</span></span>
            <Button variant="ghost" className="text-red-600" onClick={async () => { if (confirm(`Excluir o campo "${d.label}"? Os valores já preenchidos serão apagados.`)) { await api.del(`/customers/fields/${d.id}`); await load(); } }}>Excluir</Button>
          </li>
        ))}
        {!defs.length && <li className="text-slate-500">Nenhum campo ainda.</li>}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Nome do campo"><Input maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
        <Field label="Tipo"><Select value={type} onChange={(e) => setType(e.target.value as CustomFieldDef['type'])}><option value="text">Texto</option><option value="number">Número</option><option value="date">Data</option><option value="select">Lista</option></Select></Field>
      </div>
      {type === 'select' && <Field label="Opções" hint="Separadas por vírgula"><Input value={options} onChange={(e) => setOptions(e.target.value)} /></Field>}
      <ErrorText>{error}</ErrorText>
      <Button onClick={add} disabled={!label.trim()}>Adicionar campo</Button>
    </Modal>
  );
}

function DuplicatesModal({ onClose, onDone }: { onClose(): void; onDone(): void }) {
  const [groups, setGroups] = useState<{ reason: string; customers: Customer[] }[] | null>(null);
  const [error, setError] = useState('');
  const load = () => api.get<{ reason: string; customers: Customer[] }[]>('/customers/duplicates').then(setGroups);
  useEffect(() => { void load(); }, []);
  async function merge(targetId: string, sourceId: string) {
    setError('');
    try { await api.post(`/customers/${targetId}/merge`, { sourceId }); await load(); onDone(); } catch (e) { setError((e as Error).message); }
  }
  return (
    <Modal open title="Cadastros duplicados" onClose={onClose} footer={<Button variant="secondary" onClick={onClose}>Fechar</Button>}>
      {groups === null && <p className="text-sm text-slate-500">Procurando...</p>}
      {groups?.length === 0 && <p className="text-sm text-slate-500">Nenhum duplicado encontrado.</p>}
      {groups?.map((g) => (
        <div key={g.customers.map((c) => c.id).join()} className="rounded-lg border border-slate-200 p-3 text-sm">
          <div className="mb-1 text-xs text-slate-500">{g.reason === 'phone' ? 'Mesmo telefone' : 'Mesmo nome'}</div>
          {g.customers.map((c, i) => (
            <div key={c.id} className="flex items-center justify-between gap-2 py-0.5">
              <span>{c.name} <span className="text-slate-500">· {formatPhone(c.phone) || 'sem telefone'}{c.document ? ` · ${c.document}` : ''}</span></span>
              {i > 0 && <Button variant="ghost" onClick={() => confirm(`Juntar "${c.name}" em "${g.customers[0]!.name}"? O cadastro "${c.name}" será removido e o histórico passa para o outro.`) && void merge(g.customers[0]!.id, c.id)}>Juntar no primeiro</Button>}
            </div>
          ))}
        </div>
      ))}
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
