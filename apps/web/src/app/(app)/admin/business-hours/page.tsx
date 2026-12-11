'use client';

import { useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

interface Range { start: string; end: string }
interface Hours { enabled: boolean; timezone: string; days: Record<string, Range[]>; holidays: string[]; offHoursMessage: string }

const DAYS = [['1', 'Segunda'], ['2', 'Terça'], ['3', 'Quarta'], ['4', 'Quinta'], ['5', 'Sexta'], ['6', 'Sábado'], ['0', 'Domingo']] as const;
const TIMEZONES = [
  'America/Sao_Paulo', 'America/Manaus', 'America/Cuiaba', 'America/Belem', 'America/Fortaleza', 'America/Recife',
  'America/Bahia', 'America/Rio_Branco', 'America/Noronha', 'America/Porto_Velho', 'America/Boa_Vista', 'Europe/Lisbon',
];

export default function BusinessHoursPage() {
  const [hours, setHours] = useState<Hours | null>(null);
  const [openNow, setOpenNow] = useState(true);
  const [holiday, setHoliday] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.get<{ businessHours: Hours; openNow: boolean }>('/settings/business-hours').then((r) => { setHours(r.businessHours); setOpenNow(r.openNow); });
  }, []);
  if (!hours) return <p className="text-sm text-slate-500">Carregando...</p>;

  const setDay = (d: string, ranges: Range[]) => setHours({ ...hours, days: { ...hours.days, [d]: ranges } });

  async function save() {
    setError('');
    try {
      const r = await api.put<{ businessHours: Hours; openNow: boolean }>('/settings/business-hours', { businessHours: hours });
      setHours(r.businessHours);
      setOpenNow(r.openNow);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Horário de atendimento" description="Usado pelo bloco “Condição → Horário de atendimento” dos fluxos e pelo menu simples dos canais."
        actions={<>{hours.enabled && (openNow ? <Badge color="green">Aberto agora</Badge> : <Badge color="yellow">Fechado agora</Badge>)}</>} />

      <Card className="space-y-4 p-5">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={hours.enabled} onChange={(e) => setHours({ ...hours, enabled: e.target.checked })} />
          Ativar horário de atendimento (desligado = sempre aberto)
        </label>
        <Field label="Fuso horário">
          <Select value={hours.timezone} onChange={(e) => setHours({ ...hours, timezone: e.target.value })}>
            {[...new Set([hours.timezone, ...TIMEZONES])].map((t) => <option key={t}>{t}</option>)}
          </Select>
        </Field>
      </Card>

      <Card className="divide-y divide-slate-100">
        {DAYS.map(([d, label]) => {
          const ranges = hours.days[d] ?? [];
          return (
            <div key={d} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className="w-24 text-sm font-medium">{label}</span>
              {ranges.length === 0 && <span className="text-sm text-slate-400">Fechado</span>}
              {ranges.map((r, i) => (
                <span key={i} className="flex items-center gap-1">
                  <Input type="time" className="w-28 py-1" value={r.start} onChange={(e) => setDay(d, ranges.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} />
                  <span className="text-slate-400">até</span>
                  <Input type="time" className="w-28 py-1" value={r.end} onChange={(e) => setDay(d, ranges.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} />
                  <button className="px-1 text-lg text-slate-400 hover:text-red-600" aria-label="Remover intervalo" onClick={() => setDay(d, ranges.filter((_, j) => j !== i))}>×</button>
                </span>
              ))}
              {ranges.length < 6 && (
                <Button variant="ghost" className="py-1 text-xs" onClick={() => setDay(d, [...ranges, ranges.length ? { start: '13:00', end: '18:00' } : { start: '08:00', end: '18:00' }])}>+ intervalo</Button>
              )}
            </div>
          );
        })}
      </Card>

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Feriados e dias sem expediente</h2>
        <div className="flex gap-2">
          <Input type="date" className="max-w-48" value={holiday} onChange={(e) => setHoliday(e.target.value)} />
          <Button variant="secondary" disabled={!holiday} onClick={() => { setHours({ ...hours, holidays: [...new Set([...hours.holidays, holiday])].sort() }); setHoliday(''); }}>Adicionar</Button>
        </div>
        <div className="flex flex-wrap gap-2">
          {hours.holidays.map((h) => (
            <span key={h} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs">
              {h.split('-').reverse().join('/')}
              <button className="text-slate-400 hover:text-red-600" onClick={() => setHours({ ...hours, holidays: hours.holidays.filter((x) => x !== h) })}>×</button>
            </span>
          ))}
          {hours.holidays.length === 0 && <span className="text-sm text-slate-400">Nenhum.</span>}
        </div>
      </Card>

      <Card className="p-5">
        <Field label="Mensagem fora do expediente" hint="Enviada automaticamente pelo menu simples. Nos fluxos, use o bloco Condição para decidir o que fazer.">
          <Textarea rows={3} value={hours.offHoursMessage} onChange={(e) => setHours({ ...hours, offHoursMessage: e.target.value })} />
        </Field>
      </Card>

      <ErrorText>{error}</ErrorText>
      <Button onClick={save}>{saved ? 'Salvo ✓' : 'Salvar'}</Button>
    </div>
  );
}
