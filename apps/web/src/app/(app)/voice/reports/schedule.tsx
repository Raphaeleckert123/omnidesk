'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, Select } from '@/components/ui';
import { api } from '@/lib/api';

interface Schedule {
  enabled: boolean; frequency: 'daily' | 'weekly' | 'monthly'; hour: number; recipients: string[]; channelId: string;
  lastError: string; channels: { id: string; name: string }[];
}

/** Envio automático do relatório (resumo no texto, detalhamento em planilha) por um canal de e-mail da empresa. */
export function ReportSchedule() {
  const [s, setS] = useState<Schedule | null>(null);
  const [emails, setEmails] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const apply = useCallback((v: Schedule) => { setS(v); setEmails(v.recipients.join(', ')); }, []);
  useEffect(() => { api.get<Schedule>('/voice/reports/schedule').then(apply).catch(() => {}); }, [apply]);
  if (!s) return null;

  const body = () => ({
    enabled: s.enabled, frequency: s.frequency, hour: s.hour, channelId: s.channelId,
    recipients: emails.split(/[,;\s]+/).filter(Boolean),
  });
  const run = async (fn: () => Promise<string>) => {
    setError(''); setDone('');
    try { setDone(await fn()); } catch (e) { setError((e as Error).message); }
  };
  const save = () => run(async () => { apply(await api.put<Schedule>('/voice/reports/schedule', body())); return 'Salvo.'; });
  const send = () => run(async () => {
    apply(await api.put<Schedule>('/voice/reports/schedule', body()));
    await api.post('/voice/reports/schedule/send', {});
    return 'Relatório do último período enviado.';
  });

  return (
    <Card className="no-print space-y-3 p-4">
      <h2 className="text-sm font-semibold">Receber por e-mail</h2>
      {!s.channels.length ? (
        <p className="text-xs text-slate-500">Cadastre um canal de e-mail em Configurações → Canais para enviar o relatório automaticamente.</p>
      ) : (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> Enviar automaticamente
          </label>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Frequência">
              <Select value={s.frequency} onChange={(e) => setS({ ...s, frequency: e.target.value as Schedule['frequency'] })}>
                <option value="daily">Todo dia (dia anterior)</option>
                <option value="weekly">Toda segunda (semana anterior)</option>
                <option value="monthly">Todo dia 1º (mês anterior)</option>
              </Select>
            </Field>
            <Field label="Hora do envio">
              <Select value={s.hour} onChange={(e) => setS({ ...s, hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
              </Select>
            </Field>
            <Field label="Enviar pelo canal">
              <Select value={s.channelId} onChange={(e) => setS({ ...s, channelId: e.target.value })}>
                <option value="">Escolha...</option>
                {s.channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="E-mails de destino" hint="Até 10, separados por vírgula">
            <Input value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="supervisor@empresa.com.br" />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={save}>Salvar</Button>
            <Button variant="secondary" onClick={send}>Salvar e enviar agora</Button>
            <span className="text-xs text-slate-500" role="status">{done}</span>
          </div>
          {s.lastError && <p className="text-xs text-red-600">O último envio automático falhou: {s.lastError}</p>}
          <ErrorText>{error}</ErrorText>
        </>
      )}
    </Card>
  );
}
