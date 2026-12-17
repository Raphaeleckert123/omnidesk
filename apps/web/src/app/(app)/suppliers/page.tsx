'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { formatPhone } from '@/components/customer-form';
import { api, type ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { Supplier } from '@/lib/types';

const PAGE = 50;

export default function SuppliersPage() {
  const { user } = useAuth();
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [active, setActive] = useState('');
  const [offset, setOffset] = useState(0);
  const [categories, setCategories] = useState<string[]>([]);
  const [data, setData] = useState<{ total: number; items: Supplier[] }>({ total: 0, items: [] });
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<Partial<Supplier> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (q.trim()) params.set('q', q.trim());
    if (category) params.set('category', category);
    if (active) params.set('active', active);
    try {
      setData(await api.get(`/suppliers?${params}`));
      setCategories(await api.get<string[]>('/suppliers/categories'));
    } finally { setLoading(false); }
  }, [q, category, active, offset]);
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);

  return (
    <div className="max-w-6xl">
      <PageHeader title="Fornecedores" description="Cadastro de quem fornece produtos e serviços: dados, pessoa de contato e categoria. Documento e observações ficam cifrados."
        actions={<Button onClick={() => setForm({ name: '', active: true })}>Novo fornecedor</Button>} />

      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="max-w-sm" placeholder="Buscar por nome, contato, CNPJ/CPF, e-mail ou telefone" value={q} onChange={(e) => { setQ(e.target.value); setOffset(0); }} />
        <Select className="max-w-xs" value={category} onChange={(e) => { setCategory(e.target.value); setOffset(0); }} aria-label="Filtrar por categoria">
          <option value="">Todas as categorias</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </Select>
        <Select className="max-w-[10rem]" value={active} onChange={(e) => { setActive(e.target.value); setOffset(0); }} aria-label="Situação">
          <option value="">Todos</option><option value="true">Ativos</option><option value="false">Inativos</option>
        </Select>
      </div>

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr><th className="px-4 py-2.5">Fornecedor</th><th className="px-4 py-2.5">Categoria</th><th className="px-4 py-2.5">Contato</th><th className="px-4 py-2.5">Telefone</th><th className="px-4 py-2.5">Documento</th><th /></tr>
            </thead>
            <tbody>
              {data.items.map((s) => (
                <tr key={s.id} className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50" onClick={() => setForm(s)}>
                  <td className="px-4 py-2.5 font-medium">{s.name}{!s.active && <span className="ml-2"><Badge color="gray">inativo</Badge></span>}
                    {s.tradeName && <div className="text-xs font-normal text-slate-500">{s.tradeName}</div>}</td>
                  <td className="px-4 py-2.5">{s.category ? <Badge color="blue">{s.category}</Badge> : <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2.5 text-slate-600">{s.contactName ?? '—'}{s.email && <div className="text-xs text-slate-500">{s.email}</div>}</td>
                  <td className="px-4 py-2.5 text-slate-600">{formatPhone(s.phone) || <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-slate-600">{s.document ?? <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2.5 text-right"><Button variant="ghost" onClick={(e) => { e.stopPropagation(); setForm(s); }}>Editar</Button></td>
                </tr>
              ))}
              {!loading && data.items.length === 0 && (
                <tr><td colSpan={6} className="p-8 text-center text-slate-400">{q || category || active ? 'Nenhum fornecedor encontrado.' : 'Nenhum fornecedor cadastrado ainda.'}</td></tr>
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

      {form && <SupplierForm initial={form} categories={categories} canDelete={user?.role === 'admin'} onClose={() => setForm(null)} onSaved={() => { setForm(null); void load(); }} />}
    </div>
  );
}

function SupplierForm({ initial, categories, canDelete, onClose, onSaved }: {
  initial: Partial<Supplier>; categories: string[]; canDelete: boolean; onClose(): void; onSaved(): void;
}) {
  const [f, setF] = useState({
    name: initial.name ?? '', tradeName: initial.tradeName ?? '', document: initial.document ?? '', phone: initial.phone ?? '', email: initial.email ?? '',
    contactName: initial.contactName ?? '', category: initial.category ?? '', address: initial.address ?? '', notes: initial.notes ?? '', active: initial.active ?? true,
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const masked = /•/.test(f.document);
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });

  async function save() {
    setSaving(true); setError('');
    const orNull = (v: string) => v.trim() || null;
    const body = {
      name: f.name, tradeName: orNull(f.tradeName), document: masked ? undefined : orNull(f.document), phone: orNull(f.phone), email: orNull(f.email),
      contactName: orNull(f.contactName), category: orNull(f.category), address: orNull(f.address), notes: orNull(f.notes), active: f.active,
    };
    try {
      if (initial.id) await api.patch(`/suppliers/${initial.id}`, body); else await api.post('/suppliers', body);
      onSaved();
    } catch (e) { setError((e as ApiError).message); } finally { setSaving(false); }
  }

  async function remove() {
    if (!initial.id || !confirm(`Excluir o fornecedor ${initial.name}?`)) return;
    try { await api.del(`/suppliers/${initial.id}`); onSaved(); } catch (e) { setError((e as ApiError).message); }
  }

  return (
    <Modal open wide title={initial.id ? 'Editar fornecedor' : 'Novo fornecedor'} onClose={onClose}
      footer={<>
        {canDelete && initial.id && <Button variant="ghost" className="mr-auto text-red-600" onClick={remove}>Excluir</Button>}
        <Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={save} disabled={saving || !f.name.trim()}>{saving ? 'Salvando...' : 'Salvar'}</Button>
      </>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Razão social ou nome"><Input maxLength={120} value={f.name} onChange={(e) => set({ name: e.target.value })} autoFocus /></Field>
        <Field label="Nome fantasia"><Input maxLength={120} value={f.tradeName} onChange={(e) => set({ tradeName: e.target.value })} /></Field>
        <Field label="CNPJ ou CPF" hint={masked ? 'Só supervisores veem o documento completo.' : 'Opcional. Um documento por fornecedor.'}>
          <Input value={f.document} readOnly={masked} onChange={(e) => set({ document: e.target.value })} inputMode="numeric" placeholder="00.000.000/0000-00" />
        </Field>
        <Field label="Categoria" hint="Ex.: Papelaria, Internet, Manutenção">
          <Input list="supplier-categories" maxLength={60} value={f.category} onChange={(e) => set({ category: e.target.value })} />
          <datalist id="supplier-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        </Field>
        <Field label="Pessoa de contato"><Input maxLength={120} value={f.contactName} onChange={(e) => set({ contactName: e.target.value })} /></Field>
        <Field label="Telefone" hint="Com DDD. Ex.: 51 99999-0000"><Input value={f.phone} onChange={(e) => set({ phone: e.target.value })} inputMode="tel" /></Field>
        <Field label="E-mail"><Input type="email" maxLength={160} value={f.email} onChange={(e) => set({ email: e.target.value })} /></Field>
        <Field label="Endereço"><Input maxLength={300} value={f.address} onChange={(e) => set({ address: e.target.value })} /></Field>
      </div>
      <Field label="Observações" hint="Prazos, condições de pagamento, etc. Ficam cifradas."><Textarea rows={3} maxLength={4000} value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></Field>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active} onChange={(e) => set({ active: e.target.checked })} /> Fornecedor ativo</label>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
