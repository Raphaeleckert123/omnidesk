'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

interface Csat { enabled: boolean; question: string; thanks: string; askComment: boolean; commentQuestion: string; validHours: number }

export default function CsatSettingsPage() {
  const [s, setS] = useState<Csat | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { api.get<Csat>('/settings/csat').then(setS).catch((e) => setError((e as Error).message)); }, []);
  if (!s) return <p className="text-sm text-slate-500">{error || 'Carregando...'}</p>;

  async function save() {
    setError('');
    try {
      setS(await api.put<Csat>('/settings/csat', { ...s, validHours: Number(s!.validHours) }));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="max-w-3xl">
      <PageHeader title="Pesquisa de satisfação"
        description="Ao finalizar um atendimento humano no WhatsApp ou no webchat, o cliente recebe uma pergunta e responde com uma nota de 1 a 5." />
      <Card className="space-y-4 p-5">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />
          Enviar a pesquisa ao finalizar {s.enabled ? <Badge color="green">Ligada</Badge> : <Badge>Desligada</Badge>}
        </label>
        <Field label="Pergunta" hint="Diga ao cliente como responder (ex.: “de 1 a 5”). Também valem “nota 4”, “4/5” e estrelas ⭐.">
          <Textarea rows={2} maxLength={500} value={s.question} onChange={(e) => setS({ ...s, question: e.target.value })} />
        </Field>
        <Field label="Agradecimento">
          <Input maxLength={500} value={s.thanks} onChange={(e) => setS({ ...s, thanks: e.target.value })} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.askComment} onChange={(e) => setS({ ...s, askComment: e.target.checked })} />
          Nota de 1 a 3: pedir um comentário
        </label>
        {s.askComment && (
          <Field label="Pedido de comentário">
            <Input maxLength={500} value={s.commentQuestion} onChange={(e) => setS({ ...s, commentQuestion: e.target.value })} />
          </Field>
        )}
        <Field label="Esperar a resposta por (horas)" hint="Depois disso, ou se o cliente escrever outra coisa, a mensagem abre um atendimento novo.">
          <Input type="number" min={1} max={72} className="w-28" value={s.validHours} onChange={(e) => setS({ ...s, validHours: Number(e.target.value) })} />
        </Field>
        <ErrorText>{error}</ErrorText>
        <div className="flex items-center gap-3">
          <Button onClick={save}>{saved ? 'Salvo ✓' : 'Salvar'}</Button>
          <Link href="/dashboard" className="text-sm text-brand-600 hover:underline">Ver resultados no Painel →</Link>
        </div>
      </Card>
      <p className="mt-3 text-xs text-slate-500">
        As notas aparecem no atendimento, no histórico do cliente e no Painel (média, distribuição, por atendente e por canal). Os comentários ficam
        cifrados no banco. Em ligações, a pesquisa ainda não é feita.
      </p>
    </div>
  );
}
