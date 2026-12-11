'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

interface Article { id: string; title: string; content: string; active: boolean; updatedAt: string }

export default function KnowledgePage() {
  const [items, setItems] = useState<Article[]>([]);
  const [form, setForm] = useState<Partial<Article> | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<{ id: string; title: string }[] | null>(null);

  const load = useCallback(() => { api.get<Article[]>('/knowledge').then(setItems).catch(() => {}); }, []);
  useEffect(load, [load]);

  async function save() {
    if (!form) return;
    setError('');
    try {
      const body = { title: form.title, content: form.content, active: form.active ?? true };
      if (form.id) await api.patch(`/knowledge/${form.id}`, body);
      else await api.post('/knowledge', body);
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  async function search() {
    try { setHits(await api.post('/knowledge/search', { question: q })); } catch { setHits([]); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Base de conhecimento"
        description="Artigos que o assistente de IA consulta para responder clientes e sugerir respostas. Um assunto por artigo funciona melhor."
        actions={<Button onClick={() => { setError(''); setForm({ title: '', content: '', active: true }); }}>Novo artigo</Button>} />

      <Card className="space-y-2 p-4">
        <div className="flex gap-2">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Teste uma pergunta de cliente para ver quais artigos seriam encontrados"
            onKeyDown={(e) => e.key === 'Enter' && q.trim().length > 1 && search()} />
          <Button variant="secondary" disabled={q.trim().length < 2} onClick={search}>Buscar</Button>
        </div>
        {hits && <p className="text-sm text-slate-600">{hits.length ? <>Encontrados: {hits.map((h) => h.title).join(' · ')}</> : 'Nenhum artigo encontrado — a IA chamaria um atendente.'}</p>}
      </Card>

      <Card>
        <ul>
          {items.map((a) => (
            <li key={a.id} className="flex items-start justify-between gap-4 border-b border-slate-100 p-4 last:border-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{a.title}</span>
                  {!a.active && <Badge>Inativo</Badge>}
                </div>
                <p className="line-clamp-2 whitespace-pre-wrap text-sm text-slate-600">{a.content}</p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button variant="ghost" onClick={() => { setError(''); setForm(a); }}>Editar</Button>
                <Button variant="ghost" className="text-red-600" onClick={async () => { if (confirm('Excluir este artigo?')) { await api.del(`/knowledge/${a.id}`); load(); } }}>Excluir</Button>
              </div>
            </li>
          ))}
          {items.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhum artigo ainda. Comece pelas perguntas mais frequentes (prazos, horários, formas de pagamento, trocas).</li>}
        </ul>
      </Card>

      {form && (
        <Modal open title={form.id ? 'Editar artigo' : 'Novo artigo'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Título"><Input maxLength={160} value={form.title ?? ''} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Ex.: Prazo de entrega" /></Field>
          <Field label="Conteúdo" hint="Escreva como explicaria a um atendente novo. Não coloque senhas nem dados de clientes.">
            <Textarea rows={10} value={form.content ?? ''} onChange={(e) => setForm({ ...form, content: e.target.value })} />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.active ?? true} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Ativo (usado pela IA)
          </label>
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
