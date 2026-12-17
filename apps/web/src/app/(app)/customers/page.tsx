'use client';

import { useCallback, useEffect, useState } from 'react';
import { TagList, TagPicker, useTags } from '@/components/tags';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select } from '@/components/ui';
import { CustomerForm, formatPhone } from '@/components/customer-form';
import { PrivacyActions } from '@/components/privacy';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { CHANNEL_LABEL as BASE_CHANNEL_LABEL, type Customer } from '@/lib/types';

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
                <tr key={c.id} className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50" onClick={() => api.get<Customer>(`/customers/${c.id}`).then(setDetail)}>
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
          {user?.role === 'admin' && <PrivacyActions subject={{ customerId: detail.id }} name={detail.name} onDone={() => { setDetail(null); void load(); }} />}
        </Modal>
      )}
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
