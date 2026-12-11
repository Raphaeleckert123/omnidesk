'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, Modal, PageHeader, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import type { QuickReply } from '@/lib/types';

export default function QuickRepliesPage() {
  const [items, setItems] = useState<QuickReply[]>([]);
  const [form, setForm] = useState<Partial<QuickReply> | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => { api.get<QuickReply[]>('/quick-replies').then(setItems).catch(() => {}); }, []);
  useEffect(load, [load]);

  async function save() {
    if (!form) return;
    setError('');
    try {
      const body = { shortcut: form.shortcut, body: form.body };
      if (form.id) await api.patch(`/quick-replies/${form.id}`, body);
      else await api.post('/quick-replies', body);
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="max-w-3xl">
      <PageHeader title="Respostas rápidas" description="Digite / seguido do atalho na caixa de mensagem para usar."
        actions={<Button onClick={() => { setError(''); setForm({ shortcut: '', body: '' }); }}>Nova resposta</Button>} />
      <Card>
        <ul>
          {items.map((r) => (
            <li key={r.id} className="flex items-start justify-between gap-4 border-b border-slate-100 p-4 last:border-0">
              <div className="min-w-0">
                <code className="text-sm font-semibold text-brand-600">/{r.shortcut}</code>
                <p className="whitespace-pre-wrap text-sm text-slate-600">{r.body}</p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button variant="ghost" onClick={() => { setError(''); setForm(r); }}>Editar</Button>
                <Button variant="ghost" className="text-red-600" onClick={async () => { if (confirm('Excluir?')) { await api.del(`/quick-replies/${r.id}`); load(); } }}>Excluir</Button>
              </div>
            </li>
          ))}
          {items.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhuma resposta rápida.</li>}
        </ul>
      </Card>
      {form && (
        <Modal open title={form.id ? 'Editar resposta' : 'Nova resposta'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Atalho" hint="Letras minúsculas, números, - ou _">
            <Input value={form.shortcut ?? ''} onChange={(e) => setForm({ ...form, shortcut: e.target.value.toLowerCase() })} />
          </Field>
          <Field label="Texto"><Textarea rows={4} value={form.body ?? ''} onChange={(e) => setForm({ ...form, body: e.target.value })} /></Field>
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
