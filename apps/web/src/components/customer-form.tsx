'use client';

import { useEffect, useState } from 'react';
import { TagPicker } from '@/components/tags';
import { Button, ErrorText, Field, Input, Modal } from '@/components/ui';
import { api, type ApiError } from '@/lib/api';
import type { Customer, CustomFieldDef } from '@/lib/types';

export function formatPhone(p: string | null | undefined) {
  if (!p) return '';
  const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(p);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : `+${p}`;
}

/** Cadastro/edição de cliente. `endpoint` permite criar já vinculando a um atendimento. */
export function CustomerForm({ initial, onClose, onSaved, canDelete, endpoint }: {
  initial: Partial<Customer>; onClose(): void; onSaved(c: unknown): void; canDelete?: boolean; endpoint?: string;
}) {
  const [form, setForm] = useState({
    name: initial.name ?? '', document: initial.document ?? '', phone: initial.phone ?? '', tagIds: initial.tagIds ?? [], optOut: !!initial.optOut,
  });
  const [defs, setDefs] = useState<CustomFieldDef[]>([]);
  const [extra, setExtra] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(initial.customFields ?? {}).map(([k, v]) => [k, String(v)])));
  useEffect(() => { api.get<CustomFieldDef[]>('/customers/fields').then(setDefs).catch(() => {}); }, []);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const masked = /•/.test(form.document);

  async function save() {
    setSaving(true);
    setError('');
    try {
      const body = { name: form.name, document: masked ? undefined : form.document.trim() || null, phone: form.phone.trim() || null, tagIds: form.tagIds, optOut: form.optOut, ...(defs.length ? { customFields: extra } : {}) };
      const res = initial.id ? await api.patch(`/customers/${initial.id}`, body) : await api.post(endpoint ?? '/customers', body);
      onSaved(res);
    } catch (e) {
      const err = e as ApiError;
      setError(err.status === 409 ? `${err.message}. Busque pelo documento para abrir o cadastro existente.` : err.message);
    } finally { setSaving(false); }
  }

  async function remove() {
    if (!initial.id || !confirm(`Excluir o cliente ${initial.name}? Os atendimentos continuam, só perdem o vínculo.`)) return;
    await api.del(`/customers/${initial.id}`);
    onSaved(null);
  }

  return (
    <Modal open title={initial.id ? 'Editar cliente' : 'Novo cliente'} onClose={onClose}
      footer={<>
        {canDelete && initial.id && <Button variant="ghost" className="mr-auto text-red-600" onClick={remove}>Excluir</Button>}
        <Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={save} disabled={saving || !form.name.trim()}>{saving ? 'Salvando...' : 'Salvar'}</Button>
      </>}>
      <Field label="Nome"><Input maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="CPF ou CNPJ" hint={masked ? 'Só supervisores veem o documento completo.' : 'Opcional. Um documento por cliente.'}>
          <Input value={form.document} readOnly={masked} onChange={(e) => setForm({ ...form, document: e.target.value })} inputMode="numeric" placeholder="000.000.000-00" />
        </Field>
        <Field label="Telefone" hint="Com DDD. Ex.: 51 99999-0000">
          <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" />
        </Field>
      </div>
      <Field label="Etiquetas do cliente (permanentes)"><TagPicker scope="customer" value={form.tagIds} onChange={(tagIds) => setForm({ ...form, tagIds })} /></Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.optOut} onChange={(e) => setForm({ ...form, optOut: e.target.checked })} />
        Não enviar campanhas para este cliente
      </label>
      {defs.length > 0 && (
        <div className="grid grid-cols-2 gap-3" data-testid="custom-fields">
          {defs.map((d) => (
            <Field key={d.key} label={d.label}>
              {d.type === 'select' ? (
                <select className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" value={extra[d.key] ?? ''} onChange={(e) => setExtra({ ...extra, [d.key]: e.target.value })}>
                  <option value="">—</option>{d.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              ) : (
                <Input type={d.type === 'date' ? 'date' : 'text'} inputMode={d.type === 'number' ? 'decimal' : undefined} value={extra[d.key] ?? ''} onChange={(e) => setExtra({ ...extra, [d.key]: e.target.value })} />
              )}
            </Field>
          ))}
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}

