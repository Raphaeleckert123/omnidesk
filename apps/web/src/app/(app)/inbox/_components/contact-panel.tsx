'use client';

/**
 * Coluna do contato: dados, cadastro de cliente vinculado (com campos personalizados e ações de LGPD) e etiquetas do atendimento.
 */
import { useEffect, useState } from 'react';
import { CustomerForm } from '@/components/customer-form';
import { PrivacyActions } from '@/components/privacy';
import { TagList, TagPicker, useTags } from '@/components/tags';
import { Avatar, Badge, Button, ErrorText, Field, Input } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { STATUS_LABEL, type ConversationView, type Customer } from '@/lib/types';
import { CsatBadge, InsightsPanel, ReviewPanel } from './insights';

export function ContactPanel({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const [form, setForm] = useState({ name: conv.contact.name, email: conv.contact.email ?? '', phone: conv.contact.phone ?? '' });
  const [history, setHistory] = useState<ConversationView[]>([]);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const { user } = useAuth();

  useEffect(() => { setForm({ name: conv.contact.name, email: conv.contact.email ?? '', phone: conv.contact.phone ?? '' }); }, [conv.contact]);
  useEffect(() => { api.get<ConversationView[]>(`/conversations/${conv.id}/history`).then(setHistory).catch(() => {}); }, [conv.id]);

  async function save() {
    setError('');
    try {
      onSaved(await api.patch<ConversationView>(`/conversations/${conv.id}/contact`, form));
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <aside className="hidden w-72 shrink-0 space-y-5 overflow-y-auto border-l border-slate-200 bg-white p-4 xl:block">
      <div className="flex flex-col items-center gap-2 text-center">
        <Avatar name={conv.contact.name} className="h-14 w-14 text-lg" />
        <div className="font-medium">{conv.contact.name}</div>
        <Badge color="blue">{conv.channel.name}</Badge>
      </div>
      <CustomerCard conv={conv} onSaved={onSaved} />
      <ConversationTags conv={conv} onSaved={onSaved} />
      <div className="space-y-3">
        <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="E-mail"><Input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
        <Field label="Telefone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
        <ErrorText>{error}</ErrorText>
        <Button variant="secondary" className="w-full" onClick={save}>{saved ? 'Salvo ✓' : 'Salvar contato'}</Button>
      </div>
      <InsightsPanel conv={conv} onSaved={onSaved} />
      <ReviewPanel conv={conv} />
      <div className="space-y-1 text-xs text-slate-500">
        <div>Aberto em: {dateTime(conv.createdAt)}</div>
        {conv.assignedAt && <div>Atribuído em: {dateTime(conv.assignedAt)}</div>}
        {conv.closedAt && <div>Finalizado em: {dateTime(conv.closedAt)}</div>}
        {conv.csat && (
          <div className="pt-1">
            Pesquisa: {conv.csat.score != null ? <CsatBadge score={conv.csat.score} /> : <span className="italic">aguardando resposta</span>}
            {conv.csat.comment && <p className="mt-1 rounded bg-slate-50 p-1.5 text-slate-600">“{conv.csat.comment}”</p>}
          </div>
        )}
      </div>
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Atendimentos anteriores</h3>
        {history.length === 0 && <p className="text-sm text-slate-400">Nenhum.</p>}
        <ul className="space-y-2">
          {history.map((h) => (
            <li key={h.id} className="rounded-lg border border-slate-200 p-2 text-xs">
              <div className="font-medium">#{h.protocol}</div>
              <div className="text-slate-500">{dateTime(h.createdAt)} · {h.department?.name ?? '—'}</div>
              <div className="text-slate-500">{STATUS_LABEL[h.status]}{h.assignedUser ? ` · ${h.assignedUser.name}` : ''} {h.csat?.score != null && <CsatBadge score={h.csat.score} />}</div>
              {h.aiInsights?.summary && <p className="mt-1 line-clamp-4 text-slate-600" title={h.aiInsights.summary}>✨ {h.aiInsights.summary}</p>}
            </li>
          ))}
        </ul>
      </div>
      {user?.role === 'admin' && (
        <PrivacyActions subject={conv.customer ? { customerId: conv.customer.id } : { contactId: conv.contact.id }}
          name={conv.customer?.name ?? conv.contact.name} />
      )}
    </aside>
  );
}

/** Cliente cadastrado do atendimento: vincular, cadastrar ou trocar; etiquetas permanentes do cliente. */
export function CustomerCard({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const { tags } = useTags('customer');
  const [mode, setMode] = useState<'view' | 'search' | 'create' | 'tags'>('view');
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Customer[]>([]);
  const [error, setError] = useState('');
  const c = conv.customer;

  useEffect(() => {
    if (mode !== 'search' || q.trim().length < 2) { setResults([]); return; }
    const t = setTimeout(() => { api.get<{ items: Customer[] }>(`/customers?limit=8&q=${encodeURIComponent(q.trim())}`).then((r) => setResults(r.items)).catch(() => {}); }, 250);
    return () => clearTimeout(t);
  }, [q, mode]);

  async function link(customerId: string | null) {
    setError('');
    try {
      onSaved(await api.put<ConversationView>(`/conversations/${conv.id}/customer`, { customerId }));
      setMode('view');
      setQ('');
    } catch (e) { setError((e as Error).message); }
  }

  async function saveTags(tagIds: string[]) {
    if (!c) return;
    try {
      await api.patch(`/customers/${c.id}`, { tagIds });
      onSaved({ ...conv, customer: { ...c, tagIds } });
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Cliente</h3>
        {c && mode === 'view' && <button className="text-xs text-slate-500 hover:text-slate-800" onClick={() => setMode('search')}>trocar</button>}
      </div>
      {c && mode !== 'search' ? (
        <>
          <div>
            <div className="text-sm font-medium">{c.name}</div>
            {c.document && <div className="font-mono text-xs text-slate-500">{c.document}</div>}
          </div>
          {mode === 'tags'
            ? <><TagPicker scope="customer" value={c.tagIds} onChange={saveTags} /><button className="text-xs text-brand-700" onClick={() => setMode('view')}>concluir</button></>
            : (
              <div className="flex flex-wrap items-center gap-1">
                <TagList ids={c.tagIds} tags={tags} />
                <button className="text-xs text-brand-700 hover:underline" onClick={() => setMode('tags')}>{c.tagIds.length ? 'editar etiquetas' : '+ etiqueta'}</button>
              </div>
            )}
        </>
      ) : mode === 'search' ? (
        <>
          <Input autoFocus placeholder="Nome, CPF/CNPJ ou telefone" value={q} onChange={(e) => setQ(e.target.value)} />
          <ul className="space-y-1">
            {results.map((r) => (
              <li key={r.id}>
                <button className="w-full rounded-md px-2 py-1 text-left text-sm hover:bg-slate-100" onClick={() => link(r.id)}>
                  <div className="font-medium">{r.name}</div>
                  <div className="text-xs text-slate-500">{r.document ?? ''} {r.phone ?? ''}</div>
                </button>
              </li>
            ))}
          </ul>
          <div className="flex justify-between text-xs">
            <button className="text-slate-500" onClick={() => setMode('view')}>cancelar</button>
            {c && <button className="text-red-600" onClick={() => link(null)}>desvincular</button>}
          </div>
        </>
      ) : (
        <>
          <p className="text-xs text-slate-500">Contato sem cadastro. Vincule a um cliente existente ou cadastre.</p>
          <div className="flex gap-1.5">
            <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" onClick={() => setMode('search')}>Buscar</Button>
            <Button className="flex-1 px-2 py-1 text-xs" onClick={() => setMode('create')}>Cadastrar</Button>
          </div>
        </>
      )}
      <ErrorText>{error}</ErrorText>
      {mode === 'create' && (
        <CustomerForm initial={{ name: conv.contact.name, phone: conv.contact.phone ?? '', tagIds: [] }}
          endpoint={`/conversations/${conv.id}/customer`} onClose={() => setMode('view')}
          onSaved={(res) => { setMode('view'); if (res) onSaved(res as ConversationView); }} />
      )}
    </div>
  );
}

/** Etiquetas do atendimento (valem só para esta conversa). */
export function ConversationTags({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const { tags } = useTags('conversation');
  const [editing, setEditing] = useState(false);
  if (!tags.length && !conv.tagIds?.length) return null;
  async function save(tagIds: string[]) {
    try { onSaved(await api.put<ConversationView>(`/conversations/${conv.id}/tags`, { tagIds })); } catch (e) { alert((e as Error).message); }
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Etiquetas do atendimento</h3>
        <button className="text-xs text-brand-700 hover:underline" onClick={() => setEditing(!editing)}>{editing ? 'concluir' : 'editar'}</button>
      </div>
      {editing ? <TagPicker scope="conversation" value={conv.tagIds ?? []} onChange={save} />
        : conv.tagIds?.length ? <TagList ids={conv.tagIds} tags={tags} /> : <p className="text-xs text-slate-400">Nenhuma.</p>}
    </div>
  );
}
