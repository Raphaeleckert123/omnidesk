'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, PageHeader } from '@/components/ui';
import { ShortRetention } from '@/components/retention';
import { api } from '@/lib/api';

interface Privacy {
  conversationDays: number; recordingDays: number; mediaDays: number; anonymizeContacts: boolean;
  pending: { conversations: number; recordings: number; media: number };
}
type Result = { conversations: number; recordings: number; media: number; contacts: number };

const period = (d: number) => (!d ? 'sem prazo' : d % 365 === 0 ? `${d / 365} ano(s)` : d % 30 === 0 ? `${d / 30} mês(es)` : `${d} dia(s)`);

export default function PrivacySettingsPage() {
  const [s, setS] = useState<Privacy | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => { api.get<Privacy>('/settings/privacy').then(setS).catch((e) => setError((e as Error).message)); }, []);
  if (!s) return <p className="text-sm text-slate-500">{error || 'Carregando...'}</p>;

  const body = () => ({ conversationDays: Number(s.conversationDays) || 0, recordingDays: Number(s.recordingDays) || 0, mediaDays: Number(s.mediaDays) || 0, anonymizeContacts: s.anonymizeContacts });
  async function save() {
    setError('');
    try {
      setS(await api.put<Privacy>('/settings/privacy', body()));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) { setError((e as Error).message); }
  }
  async function runNow() {
    const p = s!.pending;
    if (!confirm(`Apagar agora ${p.conversations} atendimento(s), ${p.recordings} gravação(ões) e ${p.media} anexo(s)? Não pode ser desfeito.`)) return;
    setRunning(true);
    setError('');
    try {
      setResult(await api.post<Result>('/privacy/retention/run'));
      setS(await api.get<Privacy>('/settings/privacy'));
    } catch (e) { setError((e as Error).message); } finally { setRunning(false); }
  }
  const total = s.pending.conversations + s.pending.recordings + s.pending.media;
  const days = (k: 'conversationDays' | 'recordingDays' | 'mediaDays', label: string, hint: string, n: number) => (
    <Field label={label} hint={`${hint} Agora: ${period(Number(s[k]) || 0)}${n ? ` · ${n} para apagar` : ''}.`}>
      <Input type="number" min={0} max={3650} value={s[k]} onChange={(e) => setS({ ...s, [k]: Number(e.target.value) })} />
    </Field>
  );

  return (
    <div className="max-w-3xl space-y-5">
      <PageHeader title="Privacidade (LGPD)"
        description="Prazos de guarda dos dados dos clientes e atendimento aos direitos do titular." />

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Direitos do titular</h2>
        <p className="text-sm text-slate-600">
          Quando um cliente pedir a <strong>cópia dos dados</strong> ou a <strong>eliminação</strong>, abra o cadastro dele em{' '}
          <Link className="text-brand-600 underline" href="/customers">Clientes</Link> (ou o atendimento, se ele não tiver cadastro) e use
          <strong> Baixar dados</strong> ou <strong>Anonimizar</strong>. Tudo fica registrado na <Link className="text-brand-600 underline" href="/admin/audit">Auditoria</Link>, sem os dados pessoais.
        </p>
      </Card>

      <Card className="space-y-4 p-5">
        <div>
          <h2 className="font-semibold">Prazos de guarda</h2>
          <p className="text-sm text-slate-500">Em dias; 0 = guardar sem prazo (padrão). O que é apagado sai também do histórico que o atendente consulta. O sistema apaga sozinho, de hora em hora, o que passar do prazo. Protocolos, datas, tempos e notas continuam nos relatórios.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          {days('conversationDays', 'Conversas finalizadas', 'Mensagens, anexos, gravações, transcrições e análises.', s.pending.conversations)}
          {days('recordingDays', 'Gravações de ligações', 'Clientes e entre ramais. O prazo de cada canal de telefone também vale (o menor vence).', s.pending.recordings)}
          {days('mediaDays', 'Anexos', 'Fotos, áudios, vídeos e documentos (a mensagem fica).', s.pending.media)}
        </div>
        <ShortRetention days={[Number(s.conversationDays), Number(s.recordingDays)]} />
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={s.anonymizeContacts} onChange={(e) => setS({ ...s, anonymizeContacts: e.target.checked })} />
          <span>Anonimizar também os contatos sem cadastro de cliente quando todas as conversas deles já tiverem sido apagadas
            <span className="block text-xs text-slate-500">Precisa de prazo para as conversas. Clientes cadastrados não são afetados.</span></span>
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save}>{saved ? 'Salvo ✓' : 'Salvar'}</Button>
          <Button variant="secondary" disabled={running || total === 0} onClick={runNow} title="Salve antes: vale o que está salvo">
            {running ? 'Apagando...' : `Aplicar agora${total ? ` (${total})` : ''}`}
          </Button>
          {result && <span className="text-sm text-slate-600">Apagados: {result.conversations} conversa(s), {result.recordings} gravação(ões), {result.media} anexo(s), {result.contacts} contato(s) anonimizado(s).</span>}
        </div>
      </Card>
    </div>
  );
}
