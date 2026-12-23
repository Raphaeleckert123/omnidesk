'use client';

// Ramais: por qual número cada um liga para fora e onde está o telefone de mesa de cada um.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, ErrorText, Input, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { useReconnected, useSocketEvent } from '@/lib/socket';

interface Line { channelId: string; name: string; numbers: { number: string; label?: string }[]; defaultNumber: string; outbound: boolean }
interface Desk { configured: boolean; online: boolean | null; ip: string | null; usualIp: string | null; seenAt: string | null; moved: boolean; locked: boolean }
interface Ramal {
  userId: string; name: string; number: string; device: 'web' | 'desk'; online: boolean | null;
  outboundChannelId: string | null; outboundNumber: string | null; desk: Desk | null;
}
interface Data { desk: boolean; lines: Line[]; extensions: Ramal[] }

/** Valor do seletor: "linha|número"; vazio = automático. */
const keyOf = (channelId: string | null, number: string | null) => (channelId ? `${channelId}|${number ?? ''}` : '');

function NumberOptions({ lines, current }: { lines: Line[]; current?: string }) {
  const known = new Set(lines.flatMap((l) => ['', ...l.numbers.map((n) => n.number)].map((n) => keyOf(l.channelId, n))));
  return (
    <>
      <option value="">Automático (padrão da linha)</option>
      {current && !known.has(current) && <option value={current}>{current.split('|')[1] || 'Linha removida'} (não existe mais: usa o padrão)</option>}
      {lines.map((l) => (
        <optgroup key={l.channelId} label={`${l.name}${l.outbound ? '' : ' (sem ligação de saída)'}`}>
          <option value={keyOf(l.channelId, '')}>{l.name}: {l.defaultNumber ? `padrão (${l.defaultNumber})` : 'número da operadora'}</option>
          {l.numbers.map((n) => <option key={n.number} value={keyOf(l.channelId, n.number)}>{n.number}{n.label ? ` · ${n.label}` : ''}</option>)}
        </optgroup>
      ))}
    </>
  );
}

export function Extensions({ version }: { version: unknown }) {
  const [data, setData] = useState<Data | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => { api.get<Data>('/voice/numbers').then(setData).catch(() => {}); }, []);
  // `version` muda quando uma linha é salva: os números dela podem ter mudado.
  useEffect(load, [load, version]);
  useSocketEvent('desk_phones', load);
  useReconnected(load);

  const run = async (fn: () => Promise<Data>) => {
    setBusy(true);
    setError('');
    try { setData(await fn()); } catch (e) { setError((e as Error).message); load(); }
    setBusy(false);
  };
  const assign = (userIds: string[], value: string) => {
    const [channelId, number] = value.split('|');
    return run(() => api.put<Data>('/voice/numbers', { userIds, channelId: channelId || null, number: number || null }));
  };
  const desk = (u: Ramal, action: 'accept' | 'lock' | 'unlock') => run(() => api.put<Data>(`/voice/devices/${u.userId}`, { action, ...(u.desk?.ip && action !== 'unlock' ? { ip: u.desk.ip } : {}) }));

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.extensions ?? []).filter((u) => !q || u.name.toLowerCase().includes(q) || u.number.includes(q) || (u.desk?.ip ?? '').includes(q) || (u.outboundNumber ?? '').includes(q));
  }, [data, search]);

  if (!data || !data.extensions.length) return null;
  const all = shown.length > 0 && shown.every((u) => picked.has(u.userId));
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });

  return (
    <Card className="space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-xl">
          <h2 className="font-semibold">Ramais e número de saída</h2>
          <p className="text-xs text-slate-500">O número que o cliente vê quando cada ramal liga. Vale para o navegador e para o telefone de mesa ou ATA, e o mesmo número serve a vários ramais. Os números são cadastrados na linha (Editar → Números de saída).</p>
        </div>
        <div className="w-full sm:w-60"><Input aria-label="Buscar ramal" placeholder="Nome, ramal, número ou IP" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      </div>

      {picked.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-700">
          <span className="font-medium">{picked.size} selecionado{picked.size > 1 ? 's' : ''}</span>
          <div className="w-72"><Select className="py-1" aria-label="Número para os selecionados" value={bulk} onChange={(e) => setBulk(e.target.value)}><NumberOptions lines={data.lines} /></Select></div>
          <Button className="py-1" disabled={busy} onClick={() => assign([...picked], bulk).then(() => setPicked(new Set()))}>Aplicar a todos</Button>
          <Button variant="ghost" className="py-1" onClick={() => setPicked(new Set())}>Cancelar</Button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="w-8 py-2"><input type="checkbox" aria-label="Selecionar todos" checked={all} onChange={() => setPicked(all ? new Set() : new Set(shown.map((u) => u.userId)))} /></th>
              <th className="py-2 pr-3 font-medium">Ramal</th>
              <th className="py-2 pr-3 font-medium">Número de saída</th>
              {data.desk && <th className="py-2 font-medium">Telefone de mesa ou ATA</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.userId} className="border-b border-slate-100 align-top last:border-0">
                <td className="py-3"><input type="checkbox" aria-label={`Selecionar ${u.name}`} checked={picked.has(u.userId)} onChange={() => toggle(u.userId)} /></td>
                <td className="py-2 pr-3">
                  <div className="font-medium">{u.number}</div>
                  <div className="text-xs text-slate-500">{u.name}</div>
                </td>
                <td className="py-2 pr-3">
                  <Select className="min-w-56 py-1" aria-label={`Número de saída de ${u.name}`} disabled={busy} value={keyOf(u.outboundChannelId, u.outboundNumber)} onChange={(e) => assign([u.userId], e.target.value)}>
                    <NumberOptions lines={data.lines} current={keyOf(u.outboundChannelId, u.outboundNumber)} />
                  </Select>
                </td>
                {data.desk && <td className="py-2"><DeskCell u={u} busy={busy} onAction={desk} /></td>}
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={4} className="py-4 text-center text-sm text-slate-500">Nenhum ramal com esse filtro.</td></tr>}
          </tbody>
        </table>
      </div>
      {data.desk && <p className="text-xs text-slate-500">O endereço do aparelho é descoberto pela central. Ao travar, o ramal só funciona vindo daquele endereço: reserve o IP do aparelho no roteador (DHCP) antes, senão ele para de funcionar quando o endereço mudar.</p>}
    </Card>
  );
}

/** Onde está o aparelho deste ramal, e o que o administrador pode fazer. */
function DeskCell({ u, busy, onAction }: { u: Ramal; busy: boolean; onAction(u: Ramal, action: 'accept' | 'lock' | 'unlock'): void }) {
  const d = u.desk;
  if (!d) return <span className="text-xs text-slate-400">Sem aparelho</span>;
  const link = 'text-xs font-medium text-brand-600 hover:underline disabled:opacity-50';
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-slate-700">{(d.locked ? d.usualIp : d.ip) ?? 'ainda não registrou'}</span>
        {d.online ? <Badge color="green">Conectado</Badge> : <Badge color="gray">Desconectado</Badge>}
        {d.locked && <Badge color="purple">Travado</Badge>}
        {u.device === 'web' && d.configured && <span className="text-slate-500">toca no navegador</span>}
      </div>
      {d.moved && (
        <div className="rounded-lg bg-amber-50 px-2 py-1.5 text-amber-900">
          Mudou de endereço: antes {d.usualIp}, agora {d.ip}{d.seenAt ? ` (${dateTime(d.seenAt)})` : ''}. É normal quando o roteador troca o IP; se ninguém mexeu no aparelho, confira.
        </div>
      )}
      <div className="flex gap-3">
        {d.moved && <button type="button" className={link} disabled={busy} onClick={() => onAction(u, 'accept')}>Está certo</button>}
        {!d.locked && d.ip && <button type="button" className={link} disabled={busy} onClick={() => onAction(u, 'lock')}>Travar neste aparelho</button>}
        {d.locked && <button type="button" className={link} disabled={busy} onClick={() => onAction(u, 'unlock')}>Destravar</button>}
      </div>
    </div>
  );
}
