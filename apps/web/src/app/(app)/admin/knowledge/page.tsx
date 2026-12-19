'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

interface Unanswered { id: string; question: string; count: number; status: 'open' | 'answered' | 'ignored'; lastAskedAt: string }
interface Article { id: string; title: string; content: string; active: boolean; updatedAt: string }

export default function KnowledgePage() {
  const [items, setItems] = useState<Article[]>([]);
  const [form, setForm] = useState<Partial<Article> | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<'articles' | 'unanswered'>('articles');
  const [uq, setUq] = useState<Unanswered[]>([]);
  const [uStatus, setUStatus] = useState<'open' | 'answered' | 'ignored'>('open');
  const [openCount, setOpenCount] = useState(0);
  const [reply, setReply] = useState<{ id: string; question: string; title: string; content: string } | null>(null);
  const [hits, setHits] = useState<{ id: string; title: string }[] | null>(null);

  const load = useCallback(() => { api.get<Article[]>('/knowledge').then(setItems).catch(() => {}); }, []);
  useEffect(load, [load]);
  const loadU = useCallback(() => {
    api.get<{ items: Unanswered[]; open: number }>(`/knowledge/unanswered?status=${uStatus}`).then((r) => { setUq(r.items); setOpenCount(r.open); }).catch(() => {});
  }, [uStatus]);
  useEffect(loadU, [loadU]);

  async function sendReply() {
    if (!reply) return;
    setError('');
    try {
      await api.post(`/knowledge/unanswered/${reply.id}/answer`, { title: reply.title || undefined, content: reply.content });
      setReply(null); loadU(); load();
    } catch (e) { setError((e as Error).message); }
  }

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

      <div className="flex gap-2 border-b border-slate-200">
        {([['articles', 'Artigos'], ['unanswered', 'Perguntas sem resposta']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === k ? 'border-blue-600 font-medium text-blue-700' : 'border-transparent text-slate-500'}`}>
            {label}{k === 'unanswered' && openCount > 0 && <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs text-white">{openCount}</span>}
          </button>
        ))}
      </div>

      {tab === 'unanswered' && (
        <div className="space-y-3">
          <p className="text-sm text-slate-500">Perguntas dos clientes que a IA não encontrou na base. As mais repetidas aparecem primeiro: responder uma vira um artigo e a IA passa a usá-lo.</p>
          <div className="flex gap-1">
            {([['open', 'A responder'], ['answered', 'Respondidas'], ['ignored', 'Ignoradas']] as const).map(([k, label]) => (
              <Button key={k} variant={uStatus === k ? 'primary' : 'secondary'} onClick={() => setUStatus(k)}>{label}</Button>
            ))}
          </div>
          <Card>
            <ul>
              {uq.map((u) => (
                <li key={u.id} className="flex items-start justify-between gap-4 border-b border-slate-100 p-4 last:border-0">
                  <div className="min-w-0">
                    <p className="whitespace-pre-wrap text-sm">{u.question}</p>
                    <p className="mt-1 text-xs text-slate-500"><Badge color={u.count > 2 ? 'red' : 'gray'}>{u.count}× perguntada</Badge> · última vez {new Date(u.lastAskedAt).toLocaleString('pt-BR')}</p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {u.status === 'open' && <Button onClick={() => { setError(''); setReply({ id: u.id, question: u.question, title: '', content: '' }); }}>Responder</Button>}
                    {u.status === 'open' && <Button variant="ghost" onClick={async () => { await api.post(`/knowledge/unanswered/${u.id}/ignore`, {}); loadU(); }}>Ignorar</Button>}
                    {u.status === 'ignored' && <Button variant="ghost" onClick={async () => { await api.post(`/knowledge/unanswered/${u.id}/reopen`, {}); loadU(); }}>Reabrir</Button>}
                    {u.status !== 'answered' && <Button variant="ghost" className="text-red-600" onClick={async () => { await api.del(`/knowledge/unanswered/${u.id}`); loadU(); }}>Excluir</Button>}
                  </div>
                </li>
              ))}
              {uq.length === 0 && <li className="p-6 text-center text-sm text-slate-400">{uStatus === 'open' ? 'Nenhuma pergunta pendente. Quando a IA não souber responder, a pergunta aparece aqui.' : 'Nada por aqui.'}</li>}
            </ul>
          </Card>
          {reply && (
            <Modal open title="Responder e criar artigo" onClose={() => setReply(null)}
              footer={<><Button variant="secondary" onClick={() => setReply(null)}>Cancelar</Button><Button disabled={reply.content.trim().length < 2} onClick={sendReply}>Salvar na base</Button></>}>
              <p className="rounded bg-slate-50 p-2 text-sm text-slate-600">“{reply.question}”</p>
              <Field label="Título do artigo" hint="Vazio = usa a própria pergunta."><Input maxLength={160} value={reply.title} onChange={(e) => setReply({ ...reply, title: e.target.value })} /></Field>
              <Field label="Resposta" hint="Escreva como explicaria a um atendente novo. Não coloque senhas nem dados de clientes.">
                <Textarea rows={8} value={reply.content} onChange={(e) => setReply({ ...reply, content: e.target.value })} />
              </Field>
              <ErrorText>{error}</ErrorText>
            </Modal>
          )}
        </div>
      )}

      {tab === 'articles' && <>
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
      </>}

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
