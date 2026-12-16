'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button, cx, ErrorText, Field, Input, Modal, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { duration } from '@/lib/format';
import { requestOpenConversation, usePhone } from '@/lib/phone';
import { VOICE_STATUS_LABEL, type Department, type UserRow } from '@/lib/types';

const DOT: Record<string, string> = {
  offline: 'bg-slate-400', available: 'bg-emerald-500', paused: 'bg-amber-500', ringing: 'bg-sky-500 animate-pulse', oncall: 'bg-red-500', wrapup: 'bg-violet-500',
};
const PAUSES = ['Intervalo', 'Almoço', 'Reunião', 'Treinamento', 'Problema técnico'];

function useTicker(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
}

/** Telefone na barra lateral: entrar/sair, pausa, chamada tocando e controles da ligação. */
export function PhoneWidget() {
  const phone = usePhone();
  const [pauseOpen, setPauseOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [dialOpen, setDialOpen] = useState(false);
  const [number, setNumber] = useState('');
  const [dialing, setDialing] = useState(false);
  const me = phone?.me;
  const { user } = useAuth();
  useTicker(!!me?.call);
  if (!phone || !me?.enabled) return null;
  const { call, status } = me;
  const live = status !== 'offline';
  const { internal } = phone;
  const own = phone.extensions.find((x) => x.userId === user?.id)?.number;
  const colleagues = phone.extensions.filter((x) => x.userId !== user?.id);

  async function dial(n: string) {
    if (!n.trim()) return;
    setDialing(true);
    const ok = await phone!.dial({ number: n });
    setDialing(false);
    if (ok) { setNumber(''); setDialOpen(false); }
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-2.5">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="flex min-w-0 items-center gap-2 font-medium">
          <span className={cx('h-2.5 w-2.5 shrink-0 rounded-full', DOT[status])} />
          <span className="truncate">📞 {VOICE_STATUS_LABEL[status]}</span>
        </span>
        {live && phone.reg !== 'registered' && <span className="text-xs text-amber-700">conectando...</span>}
      </div>
      {own && <div className="text-xs text-slate-500">Seu ramal: <b>{own}</b></div>}
      {status === 'paused' && me.reason && <div className="text-xs text-slate-500">{me.reason}</div>}
      {!me.connected && live && <div className="text-xs text-red-700">Servidor de voz fora do ar.</div>}

      {phone.incoming && (
        <div className="space-y-2 rounded-lg bg-sky-50 p-2">
          <div className="text-sm font-medium text-sky-900">{call?.contactName || call?.from || internal?.name || 'Chamada'}</div>
          {call && <div className="text-xs text-sky-800">{call.from} · {call.departmentName}</div>}
          {internal && <div className="text-xs text-sky-800">Ramal {internal.number}</div>}
          <div className="flex gap-2">
            <Button className="flex-1 py-1" onClick={phone.answer}>Atender</Button>
            <Button variant="secondary" className="py-1" onClick={phone.reject}>Recusar</Button>
          </div>
        </div>
      )}

      {internal && internal.state !== 'ringing' && (
        <div className="space-y-2 rounded-lg bg-red-50 p-2">
          <div className="text-sm font-medium text-red-900">{internal.name}</div>
          <div className="text-xs text-red-800">Ramal {internal.number} · {internal.state === 'live' ? 'em ligação' : 'chamando...'}</div>
          <Button variant="danger" className="px-2 py-1 text-xs" onClick={phone.hangupInternal}>Desligar</Button>
        </div>
      )}

      {call && status === 'oncall' && call.direction === 'out' && call.status !== 'answered' && (
        <div className="space-y-2 rounded-lg bg-sky-50 p-2">
          <div className="text-sm font-medium text-sky-900">Ligando para {call.contactName || call.from}</div>
          <div className="text-xs text-sky-800">{call.from} · {call.status === 'dialing' ? 'chamando o cliente...' : 'conectando o seu telefone...'}</div>
          <Button variant="danger" className="px-2 py-1 text-xs" onClick={phone.hangup}>Cancelar</Button>
        </div>
      )}

      {call && status === 'oncall' && (call.direction !== 'out' || call.status === 'answered') && (
        <div className="space-y-2 rounded-lg bg-red-50 p-2">
          <div className="text-sm font-medium text-red-900">{call.direction === 'out' ? '↗ ' : ''}{call.contactName || call.from}</div>
          <div className="text-xs text-red-800">
            {call.from}{call.departmentName ? ` · ${call.departmentName}` : ''}{call.answeredAt ? ` · ${duration(Math.round((Date.now() - call.answeredAt) / 1000))}` : ''}
            {call.held && ' · em espera'}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => phone.hold(!call.held)}>{call.held ? 'Retomar' : 'Espera'}</Button>
            <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => setTransferOpen(true)}>Transferir</Button>
            <Button variant="danger" className="px-2 py-1 text-xs" onClick={phone.hangup}>Desligar</Button>
          </div>
          <Link href="/inbox" onClick={() => requestOpenConversation(call.conversationId)} className="block text-xs text-brand-700 hover:underline">Abrir atendimento e notas</Link>
        </div>
      )}

      <div className="flex gap-1.5">
        {!live && <Button className="flex-1 py-1 text-xs" disabled={phone.busy} onClick={phone.join}>Entrar no telefone</Button>}
        {status === 'available' && <Button variant="secondary" className="flex-1 py-1 text-xs" onClick={() => setPauseOpen(true)}>Pausar</Button>}
        {(status === 'paused' || status === 'wrapup') && (
          <Button className="flex-1 py-1 text-xs" onClick={() => phone.setStatus('available')}>Ficar disponível</Button>
        )}
        {live && !call && !internal && <Button variant="ghost" className="py-1 text-xs" disabled={phone.busy} onClick={phone.leave}>Sair</Button>}
      </div>
      {!call && !internal && !phone.incoming && (dialOpen ? (<>
        <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); void dial(number); }}>
          <Input autoFocus inputMode="tel" placeholder="Ramal ou número" value={number} onChange={(e) => setNumber(e.target.value)} className="py-1 text-xs" />
          <Button type="submit" className="px-2 py-1 text-xs" disabled={dialing}>Ligar</Button>
        </form>
        <ul className="max-h-32 overflow-y-auto text-xs">
          {colleagues.map((x) => (
            <li key={x.userId}>
              <button type="button" disabled={dialing} onClick={() => dial(x.number)} className="flex w-full items-center gap-2 rounded px-1 py-1 text-left hover:bg-slate-100">
                <span className={cx('h-2 w-2 shrink-0 rounded-full', x.online ? 'bg-emerald-500' : 'bg-slate-300')} title={x.online ? 'Telefone ligado' : 'Telefone desligado'} />
                <span className="tabular-nums">{x.number}</span><span className="truncate">{x.name}</span>
              </button>
            </li>
          ))}
        </ul>
      </>) : (
        <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => { phone.loadExtensions(); setDialOpen(true); }}>Ligar para ramal ou número</button>
      ))}
      {phone.error && <div className="text-xs"><ErrorText>{phone.error}</ErrorText></div>}

      {pauseOpen && (
        <Modal open title="Motivo da pausa" onClose={() => setPauseOpen(false)}>
          <div className="grid grid-cols-2 gap-2">
            {PAUSES.map((r) => (
              <Button key={r} variant="secondary" onClick={() => { setPauseOpen(false); void phone.setStatus('paused', r); }}>{r}</Button>
            ))}
          </div>
        </Modal>
      )}
      {transferOpen && <TransferCall onClose={() => setTransferOpen(false)} />}
    </div>
  );
}

function TransferCall({ onClose }: { onClose(): void }) {
  const phone = usePhone()!;
  const { user } = useAuth();
  const [departments, setDepartments] = useState<Department[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [dest, setDest] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
  }, []);

  async function go() {
    const [kind, id] = dest.split(':');
    if (!id) return setError('Escolha o destino');
    await phone.transfer(kind === 'd' ? { departmentId: id } : { userId: id });
    onClose();
  }

  return (
    <Modal open title="Transferir chamada" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={go}>Transferir</Button></>}>
      <Field label="Para" hint="O cliente ouve a música de espera até alguém atender. Para setor, vai para a fila dele.">
        <Select value={dest} onChange={(e) => setDest(e.target.value)}>
          <option value="">Escolha...</option>
          <optgroup label="Setor (fila)">
            {departments.map((d) => <option key={d.id} value={`d:${d.id}`}>{d.name}</option>)}
          </optgroup>
          <optgroup label="Atendente">
            {users.filter((u) => u.id !== user?.id && u.active !== false).map((u) => <option key={u.id} value={`u:${u.id}`}>{u.name}</option>)}
          </optgroup>
        </Select>
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
