'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';

interface FlowRow { id: string; name: string; publishedAt: string | null; updatedAt: string; hasUnpublishedChanges: boolean; channels: string[] }

export default function FlowsPage() {
  const router = useRouter();
  const [items, setItems] = useState<FlowRow[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => { api.get<FlowRow[]>('/flows').then(setItems).catch(() => {}); }, []);
  useEffect(load, [load]);

  async function create() {
    setError('');
    try {
      const f = await api.post<{ id: string }>('/flows', { name });
      router.push(`/admin/flows/${f.id}`);
    } catch (e) { setError((e as Error).message); }
  }

  async function remove(f: FlowRow) {
    if (!confirm(`Excluir o fluxo "${f.name}"?`)) return;
    try { await api.del(`/flows/${f.id}`); load(); } catch (e) { alert((e as Error).message); }
  }

  return (
    <div className="max-w-4xl">
      <PageHeader title="Fluxos (chatbot / URA)" description="Monte o atendimento automático arrastando blocos. Depois de publicar, escolha o fluxo na tela de Canais."
        actions={<Button onClick={() => { setName(''); setError(''); setCreating(true); }}>Novo fluxo</Button>} />
      <div className="space-y-3">
        {items.map((f) => (
          <Card key={f.id} className="flex items-center justify-between p-4">
            <div>
              <Link href={`/admin/flows/${f.id}`} className="font-medium hover:underline">{f.name}</Link>
              <div className="mt-1 flex flex-wrap gap-1">
                {f.publishedAt ? <Badge color="green">Publicado em {dateTime(f.publishedAt)}</Badge> : <Badge color="yellow">Nunca publicado</Badge>}
                {f.publishedAt && f.hasUnpublishedChanges && <Badge color="yellow">Alterações não publicadas</Badge>}
                {f.channels.map((c) => <Badge key={c} color="blue">{c}</Badge>)}
              </div>
            </div>
            <div className="flex gap-1">
              <Link href={`/admin/flows/${f.id}`}><Button variant="secondary">Editar</Button></Link>
              <Button variant="ghost" className="text-red-600" onClick={() => remove(f)}>Excluir</Button>
            </div>
          </Card>
        ))}
        {items.length === 0 && <p className="text-sm text-slate-500">Nenhum fluxo ainda. Crie o primeiro: ele já vem com um modelo pronto (horário de atendimento, boas-vindas e menu de setores).</p>}
      </div>
      <Modal open={creating} title="Novo fluxo" onClose={() => setCreating(false)}
        footer={<><Button variant="secondary" onClick={() => setCreating(false)}>Cancelar</Button><Button onClick={create} disabled={name.trim().length < 2}>Criar</Button></>}>
        <Field label="Nome"><Input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="Ex.: Atendimento principal" /></Field>
        <ErrorText>{error}</ErrorText>
      </Modal>
    </div>
  );
}
