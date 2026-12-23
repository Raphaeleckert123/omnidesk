'use client';

/**
 * Conversa aberta: cabeçalho com as ações (assumir, transferir, encerrar, reabrir, prioridade), histórico de movimentações, mensagens e composição.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, ErrorText, Modal, Select } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { markSelfAssigned } from '@/lib/notifications';
import { usePhone } from '@/lib/phone';
import { useReconnected, useSocketEvent } from '@/lib/socket';
import { isSupervisor, PRIORITY_LABEL, STATUS_LABEL, type ConversationEventRow, type ConversationView, type Message } from '@/lib/types';
import { STATUS_COLOR } from './shared';
import { Bubble } from './message-bubble';
import { Composer } from './composer';
import { ContactPanel } from './contact-panel';
import { HistoryModal, type OpenAt } from './history';
import { TransferModal } from './transfer-modal';

export const EVENT_LABEL: Record<ConversationEventRow['type'], (d: Record<string, any> | null) => string> = {
  accepted: () => 'assumiu o atendimento',
  transferred: (d) => `transferiu para ${d?.toUserName ?? (d?.toDepartmentName ? `o setor ${d.toDepartmentName}` : '—')}${d?.note ? ` (${d.note})` : ''}`,
  closed: () => 'finalizou o atendimento',
  reopened: () => 'reabriu o atendimento',
  priority: (d) => `mudou a prioridade para ${PRIORITY_LABEL[Number(d?.to ?? 0)]}`,
  sla_breached: (d) => (d?.firstResponse ? 'SLA estourado: primeira resposta' : 'SLA estourado: tempo de resolução'),
  stalled: (d) => `cliente aguardando resposta há mais de ${d?.minutes ?? '?'} min`,
};

export function EventsModal({ convId, onClose }: { convId: string; onClose(): void }) {
  const [rows, setRows] = useState<ConversationEventRow[] | null>(null);
  useEffect(() => { api.get<ConversationEventRow[]>(`/conversations/${convId}/events`).then(setRows).catch(() => setRows([])); }, [convId]);
  return (
    <Modal open title="Histórico de movimentações" onClose={onClose} footer={<Button variant="secondary" onClick={onClose}>Fechar</Button>}>
      {rows === null && <p className="text-sm text-slate-400">Carregando...</p>}
      {rows?.length === 0 && <p className="text-sm text-slate-400">Nenhuma movimentação registrada.</p>}
      <ul className="space-y-2 text-sm">
        {rows?.map((e) => (
          <li key={e.id} className="flex gap-3">
            <span className="w-32 shrink-0 text-xs text-slate-400">{dateTime(e.createdAt)}</span>
            <span><strong>{e.userName ?? 'Sistema'}</strong> {EVENT_LABEL[e.type](e.detail)}</span>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

export function ConversationPanel({ id, onChanged, onGone }: { id: string; onChanged(): void; onGone(): void }) {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const [conv, setConv] = useState<ConversationView | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError] = useState('');
  const [transferOpen, setTransferOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [past, setPast] = useState<{ at: OpenAt | null } | null>(null);
  const phone = usePhone();
  const [calling, setCalling] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const loaded = useRef(false);
  const stickRef = useRef(true); // a lista está "colada" no fim? (para rolar quando uma imagem termina de carregar)

  const reload = useCallback(async () => {
    try {
      const [c, m] = await Promise.all([api.get<ConversationView>(`/conversations/${id}`), api.get<Message[]>(`/conversations/${id}/messages`)]);
      setConv(c);
      loaded.current = true;
      // Mensagem que chegou ao vivo depois que o servidor montou a resposta continua na tela.
      setMessages((prev) => {
        const ids = new Set(m.map((x) => x.id)), last = m.at(-1)?.createdAt ?? '';
        return [...m, ...prev.filter((x) => !ids.has(x.id) && x.createdAt > last)];
      });
    } catch (err) {
      // Com a conversa na tela, só sai dela quem perdeu o acesso (ex.: transferida para outra pessoa); rede fora do ar, não.
      if (loaded.current && !(err instanceof ApiError && (err.status === 403 || err.status === 404))) return;
      onGone();
    }
  }, [id, onGone]);

  useEffect(() => { void reload(); }, [reload]);
  useReconnected(reload);
  useEffect(() => { stickRef.current = true; bottomRef.current?.scrollIntoView({ block: 'end' }); }, [messages.length]);

  useSocketEvent<{ conversationId: string; message: Message }>('message', useCallback(({ conversationId, message }) => {
    if (conversationId !== id) return;
    setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
  }, [id]));

  useSocketEvent<ConversationView & { removed?: boolean }>('conversation', useCallback((c) => {
    if (c.id !== id) return;
    if (c.removed) onGone();
    else setConv(c);
  }, [id, onGone]));

  // Mensagem alterada (ex.: a transcrição de um áudio ficou pronta).
  useSocketEvent<{ conversationId: string; message: Message }>('message_update', useCallback(({ conversationId, message }) => {
    if (conversationId !== id) return;
    setMessages((prev) => prev.map((m) => (m.id === message.id ? message : m)));
  }, [id]));

  useSocketEvent<{ conversationId: string; messageId: string; deliveryStatus: string }>('message_status', useCallback((s) => {
    if (s.conversationId !== id) return;
    setMessages((prev) => prev.map((m) => (m.id === s.messageId ? { ...m, deliveryStatus: s.deliveryStatus } : m)));
  }, [id]));

  if (!conv) return <div className="flex flex-1 items-center justify-center text-sm text-slate-400">Carregando...</div>;

  const mine = conv.assignedUser?.id === user?.id;
  // Chamadas de telefone são distribuídas e transferidas pelo telefone do painel, não por aqui.
  const isVoice = conv.channel.type === 'voice';
  const canAccept = !isVoice && (conv.status === 'queued' || conv.status === 'bot' || (conv.status === 'open' && !mine && sup));
  const canManage = !isVoice && conv.status !== 'closed' && (mine || sup);
  // Ligar para o cliente com um clique (a central confere se a ligação de saída está liberada e o número).
  const canCall = !!phone?.me?.enabled && !phone.me.call && (!!conv.contact.phone || ['voice', 'whatsapp'].includes(conv.channel.type));

  async function act(fn: () => Promise<unknown>) {
    setError('');
    try {
      await fn();
      await reload();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <>
      <section className="flex min-w-0 flex-1 flex-col bg-slate-50">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate font-semibold">{conv.contact.name}</h2>
              <Badge color={STATUS_COLOR[conv.status]}>{STATUS_LABEL[conv.status]}</Badge>
            </div>
            <p className="text-xs text-slate-500">
              Protocolo {conv.protocol} · {conv.department?.name ?? 'Sem setor'}
              {conv.assignedUser && ` · ${conv.assignedUser.name}`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {canCall && (
              <Button variant="secondary" disabled={calling} title="Ligar para o cliente pelo telefone do painel"
                onClick={async () => { setCalling(true); setError(''); const ok = await phone!.dial({ conversationId: id }); setCalling(false); if (!ok) setError('Não foi possível ligar: veja o aviso no telefone (barra lateral).'); }}>
                📞 Ligar
              </Button>
            )}
            {canAccept && <Button onClick={() => act(() => { markSelfAssigned(id); return api.post(`/conversations/${id}/accept`); })}>{conv.status === 'open' ? 'Assumir' : 'Atender'}</Button>}
            {canManage && (
              <div className="w-28">
                <Select className="text-sm" value={conv.priority} aria-label="Prioridade" title="Prioridade do atendimento"
                  onChange={(e) => act(() => api.patch(`/conversations/${id}/priority`, { priority: Number(e.target.value) }))}>
                  {PRIORITY_LABEL.map((l, i) => <option key={l} value={i}>{l}</option>)}
                </Select>
              </div>
            )}
            {conv.status === 'closed' && !isVoice && (mine || sup) && (
              <Button variant="secondary" onClick={() => act(() => api.post(`/conversations/${id}/reopen`))}>Reabrir</Button>
            )}
            <Button variant="ghost" onClick={() => setPast({ at: null })} title="Atendimentos anteriores deste cliente e pesquisa em todas as conversas">🔎 Histórico</Button>
            <Button variant="ghost" onClick={() => setEventsOpen(true)} title="Quem assumiu, transferiu, finalizou...">Movimentações</Button>
            {canManage && <Button variant="secondary" onClick={() => setTransferOpen(true)}>Transferir</Button>}
            {canManage && (
              <Button variant="secondary" onClick={() => confirm('Finalizar este atendimento?') && act(() => api.post(`/conversations/${id}/close`))}>
                Finalizar
              </Button>
            )}
          </div>
        </header>
        {error && <div className="px-5 pt-3"><ErrorText>{error}</ErrorText></div>}

        <div
          className="flex-1 space-y-2 overflow-y-auto px-5 py-4"
          onScroll={(e) => { const el = e.currentTarget; stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
          onLoadCapture={() => { if (stickRef.current) bottomRef.current?.scrollIntoView({ block: 'end' }); }}
        >
          {messages.map((m) => <Bubble key={m.id} m={m} convId={id} onMedia={(media) => setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, media } : x)))} />)}
          <div ref={bottomRef} />
        </div>

        <Composer conv={conv} canReply={mine && conv.status === 'open'} />
      </section>

      <ContactPanel conv={conv} onSaved={setConv} onHistory={(at) => setPast({ at })} />

      {past && <HistoryModal conv={conv} start={past.at} onClose={() => setPast(null)} />}
      {eventsOpen && <EventsModal convId={id} onClose={() => setEventsOpen(false)} />}
      {transferOpen && (
        <TransferModal conv={conv} onClose={() => setTransferOpen(false)}
          onDone={() => { setTransferOpen(false); void reload(); onChanged(); }} />
      )}
    </>
  );
}
