'use client';

import { useState } from 'react';
import { TagChip, useTags } from '@/components/tags';
import { Button, Card, ErrorText, Field, Input, Modal, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import type { Tag, TagScope } from '@/lib/types';

const COLORS = ['#2563eb', '#0891b2', '#059669', '#65a30d', '#ca8a04', '#ea580c', '#dc2626', '#db2777', '#7c3aed', '#475569'];
const SCOPES: { scope: TagScope; title: string; description: string }[] = [
  { scope: 'customer', title: 'Etiquetas de cliente', description: 'Permanentes: ficam no cadastro e aparecem em todos os atendimentos do cliente. Servem também para escolher o público das campanhas.' },
  { scope: 'conversation', title: 'Etiquetas de atendimento', description: 'Valem só para o atendimento em que foram aplicadas (assunto, resultado, motivo do contato...).' },
];

export default function TagsPage() {
  const { all, reload } = useTags();
  const [form, setForm] = useState<Partial<Tag> | null>(null);
  const [error, setError] = useState('');

  async function save() {
    if (!form) return;
    setError('');
    try {
      if (form.id) await api.patch(`/tags/${form.id}`, { name: form.name, color: form.color });
      else await api.post('/tags', { name: form.name, color: form.color, scope: form.scope });
      setForm(null);
      await reload();
    } catch (e) { setError((e as Error).message); }
  }

  async function remove(t: Tag) {
    if (!confirm(`Excluir a etiqueta "${t.name}"? Ela sai de todos os ${t.scope === 'customer' ? 'clientes' : 'atendimentos'} em que está.`)) return;
    await api.del(`/tags/${t.id}`);
    await reload();
  }

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Etiquetas" description="Organize clientes e atendimentos por cor e nome; filtre a lista de atendimentos e os clientes por etiqueta." />
      {SCOPES.map(({ scope, title, description }) => {
        const list = all.filter((t) => t.scope === scope);
        return (
          <Card key={scope}>
            <div className="flex items-start justify-between gap-4 border-b border-slate-100 p-4">
              <div>
                <h2 className="font-semibold">{title}</h2>
                <p className="text-sm text-slate-500">{description}</p>
              </div>
              <Button onClick={() => { setError(''); setForm({ scope, name: '', color: COLORS[list.length % COLORS.length] }); }}>Nova etiqueta</Button>
            </div>
            <ul>
              {list.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-4 border-b border-slate-100 px-4 py-2.5 last:border-0">
                  <TagChip tag={t} />
                  <div className="flex shrink-0 gap-1">
                    <Button variant="ghost" onClick={() => { setError(''); setForm(t); }}>Editar</Button>
                    <Button variant="ghost" className="text-red-600" onClick={() => remove(t)}>Excluir</Button>
                  </div>
                </li>
              ))}
              {list.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhuma etiqueta.</li>}
            </ul>
          </Card>
        );
      })}
      {form && (
        <Modal open title={form.id ? 'Editar etiqueta' : form.scope === 'customer' ? 'Nova etiqueta de cliente' : 'Nova etiqueta de atendimento'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save} disabled={!form.name?.trim()}>Salvar</Button></>}>
          <Field label="Nome"><Input maxLength={40} value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
          <Field label="Cor">
            <div className="flex flex-wrap items-center gap-2">
              {COLORS.map((c) => (
                <button key={c} type="button" onClick={() => setForm({ ...form, color: c })} aria-label={`Cor ${c}`} aria-pressed={form.color === c}
                  className="h-7 w-7 rounded-full ring-offset-2 transition aria-pressed:ring-2 aria-pressed:ring-slate-500" style={{ backgroundColor: c }} />
              ))}
              <input type="color" value={form.color ?? '#2563eb'} onChange={(e) => setForm({ ...form, color: e.target.value })} className="h-7 w-10 cursor-pointer rounded border border-slate-300" aria-label="Outra cor" />
            </div>
          </Field>
          {form.name && <div className="text-sm text-slate-500">Prévia: <TagChip tag={{ id: '', name: form.name, color: form.color ?? '#2563eb', scope: form.scope ?? 'conversation' }} /></div>}
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
