'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CustomerForm } from '@/components/customer-form';
import { PrivacyActions } from '@/components/privacy';
import { ReviewDetails, scoreColor } from '@/components/review';
import { TagList, TagPicker, useTags } from '@/components/tags';
import { Avatar, Badge, Button, cx, ErrorText, Field, Input, Modal, Select, Textarea } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { clock, dateTime, duration, timeAgo } from '@/lib/format';
import { OPEN_EVENT, OPEN_KEY, usePhone } from '@/lib/phone';
import { useSocketEvent } from '@/lib/socket';
import { playSound } from '@/lib/sounds';
import { CHANNEL_LABEL, INTERNAL_CALL_LABEL, isSupervisor, PRIORITY_LABEL, STATUS_LABEL, templateBody, templateVarCount, WHATSAPP_WINDOW_MS, type AiInsights, type ConversationEventRow, type ConversationReview, type ConversationView, type Customer, type Department, type InternalCallRow, type Message, type QuickReply, type UserRow, type WaTemplate } from '@/lib/types';

type View = 'mine' | 'queue' | 'all' | 'closed';
const VIEWS: { id: View; label: string; supervisorOnly?: boolean }[] = [
  { id: 'mine', label: 'Meus' },
  { id: 'queue', label: 'Fila' },
  { id: 'all', label: 'Todos', supervisorOnly: true },
  { id: 'closed', label: 'Finalizados' },
];

const STATUS_COLOR = { bot: 'purple', queued: 'yellow', open: 'green', closed: 'gray' } as const;

/** Item da lista: atendimento ou ligação entre ramais (só nos finalizados). */
type ListItem = { at: string; conv: ConversationView; call?: undefined } | { at: string; call: InternalCallRow; conv?: undefined };
const matchesCall = (c: InternalCallRow, q: string) => [c.fromName, c.toName, c.fromExt, c.toExt].some((v) => v.toLowerCase().includes(q));

interface AlertRow { kind: 'stalled' | 'sla'; conversationId: string; protocol: string; contactName: string; minutes: number | null; firstResponse: boolean | null }

const EVENT_LABEL: Record<ConversationEventRow['type'], (d: Record<string, any> | null) => string> = {
  accepted: () => 'assumiu o atendimento',
  transferred: (d) => `transferiu para ${d?.toUserName ?? (d?.toDepartmentName ? `o setor ${d.toDepartmentName}` : '—')}${d?.note ? ` (${d.note})` : ''}`,
  closed: () => 'finalizou o atendimento',
  reopened: () => 'reabriu o atendimento',
  priority: (d) => `mudou a prioridade para ${PRIORITY_LABEL[Number(d?.to ?? 0)]}`,
  sla_breached: (d) => (d?.firstResponse ? 'SLA estourado: primeira resposta' : 'SLA estourado: tempo de resolução'),
  stalled: (d) => `cliente aguardando resposta há mais de ${d?.minutes ?? '?'} min`,
};

function EventsModal({ convId, onClose }: { convId: string; onClose(): void }) {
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

export default function InboxPage() {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const [view, setView] = useState<View>('mine');
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [flagFilter, setFlagFilter] = useState('');
  const [prioFilter, setPrioFilter] = useState('');
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const { all: allTags } = useTags();
  const [lists, setLists] = useState<Record<View, ConversationView[]>>({ mine: [], queue: [], all: [], closed: [] });
  const [calls, setCalls] = useState<InternalCallRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [channels, setChannels] = useState<{ id: string; type: string; name: string }[]>([]);
  const [outboundOpen, setOutboundOpen] = useState(false);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const views: View[] = ['mine', 'queue', ...(sup ? (['all'] as View[]) : []), 'closed'];
    const q = (search.trim() ? `&search=${encodeURIComponent(search.trim())}` : '') + (tagFilter ? `&tagId=${tagFilter}` : '') + (flagFilter ? `&flag=${flagFilter}` : '') + (prioFilter ? `&priority=${prioFilter}` : '');
    api.get<InternalCallRow[]>('/voice/internal-calls?limit=100').then((r) => setCalls(r.filter((c) => c.endedAt))).catch(() => {});
    const results = await Promise.all(views.map((v) => api.get<ConversationView[]>(`/conversations?view=${v}${q}`).catch(() => [])));
    const next = { mine: [], queue: [], all: [], closed: [] } as Record<View, ConversationView[]>;
    views.forEach((v, i) => { next[v] = results[i]!; });

    setLists(next);
  }, [search, tagFilter, flagFilter, prioFilter, sup]);

  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => { void load(); }, 250);
  }, [load]);

  useEffect(() => { void load(); }, [load]);
  // Aberto a partir do telefone (chamada em curso): seleciona a conversa da ligação.
  useEffect(() => {
    const open = (id: string | null) => { if (id) { setSelectedId(id); sessionStorage.removeItem(OPEN_KEY); } };
    open(sessionStorage.getItem(OPEN_KEY));
    const onOpen = (e: Event) => open((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);
  useEffect(() => { api.get<{ id: string; type: string; name: string }[]>('/channels/active').then(setChannels).catch(() => {}); }, []);
  const hasWhatsApp = channels.some((c) => c.type === 'whatsapp');
  useEffect(() => { document.title = lists.mine.length ? `(${lists.mine.length}) OmniDesk` : 'OmniDesk'; }, [lists.mine.length]);

  useSocketEvent('conversation', scheduleReload);
  useSocketEvent('message', scheduleReload);
  useSocketEvent('connect', scheduleReload);
  useSocketEvent<AlertRow>('alert', useCallback((a) => { setAlerts((prev) => [a, ...prev.filter((x) => x.conversationId !== a.conversationId || x.kind !== a.kind)].slice(0, 5)); playSound('message'); }, []));
  // Ligação entre ramais terminou: a gravação chega logo depois.
  useSocketEvent<{ status: string }>('voice_internal', useCallback((e) => {
    if (e.status === 'ended') for (const ms of [1500, 5000]) setTimeout(scheduleReload, ms);
  }, [scheduleReload]));

  const onGone = useCallback(() => { setSelectedId(null); scheduleReload(); }, [scheduleReload]);
  const q = search.trim().toLowerCase();
  const current: ListItem[] = lists[view].map((conv) => ({ at: conv.lastMessageAt ?? '', conv }));
  if (view === 'closed') {
    current.push(...calls.filter((c) => !q || matchesCall(c, q)).map((call) => ({ at: call.startedAt, call })));
    current.sort((a, b) => Date.parse(b.at || '0') - Date.parse(a.at || '0'));
  }
  const selectedCall = calls.find((c) => c.id === selectedId);
  const counts = { mine: lists.mine.length, queue: lists.queue.length, all: lists.all.length, closed: 0 };

  return (
    <div className="flex h-full">
      {/* Lista de conversas */}
      <section className={cx('w-full shrink-0 flex-col border-r border-slate-200 bg-white md:flex md:w-80', (selectedId || selectedCall) ? 'hidden' : 'flex')}>
        <div className="space-y-3 border-b border-slate-200 p-3">
          {hasWhatsApp && (
            <Button variant="secondary" className="w-full" onClick={() => setOutboundOpen(true)}>+ Nova conversa (WhatsApp)</Button>
          )}
          {alerts.length > 0 && (
            <div className="space-y-1" role="alert">
              {alerts.map((a) => (
                <div key={a.kind + a.conversationId} className="flex items-start justify-between gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">
                  <button type="button" className="text-left" onClick={() => { setSelectedId(a.conversationId); setAlerts((p) => p.filter((x) => x !== a)); }}>
                    <strong>{a.contactName}</strong> ({a.protocol}): {a.kind === 'sla' ? (a.firstResponse ? 'SLA da primeira resposta estourado' : 'SLA de resolução estourado') : `cliente esperando há mais de ${a.minutes} min`}
                  </button>
                  <button type="button" aria-label="Dispensar" onClick={() => setAlerts((p) => p.filter((x) => x !== a))}>✕</button>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1">
            {VIEWS.filter((v) => !v.supervisorOnly || sup).map((v) => (
              <button key={v.id} onClick={() => { setView(v.id); if (v.id === 'closed') scheduleReload(); }}
                className={cx('flex-1 rounded-md px-2 py-1.5 text-xs font-medium', view === v.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
                {v.label}
                {v.id !== 'closed' && counts[v.id] > 0 && (
                  <span className={cx('ml-1 rounded-full px-1.5 text-[10px]', v.id === 'queue' ? 'bg-amber-200 text-amber-900' : 'bg-brand-100 text-brand-700')}>{counts[v.id]}</span>
                )}
              </button>
            ))}
          </div>
          <div className="flex gap-1.5">
            <div className="min-w-0 flex-1"><Input placeholder="Nome, telefone ou protocolo" value={search} onChange={(e) => setSearch(e.target.value)} /></div>

          </div>
          <div className="flex gap-1.5">
            <div className="min-w-0 flex-1"><Select className="text-xs" value={flagFilter} onChange={(e) => setFlagFilter(e.target.value)} aria-label="Filtrar por situação" title="Filtrar por situação">
              <option value="">Situação</option><option value="breached">SLA estourado</option><option value="stalled">Parados</option><option value="unanswered">Sem resposta</option>
            </Select></div>
            <div className="min-w-0 flex-1"><Select className="text-xs" value={prioFilter} onChange={(e) => setPrioFilter(e.target.value)} aria-label="Filtrar por prioridade" title="Filtrar por prioridade">
              <option value="">Prioridade</option><option value="1">Alta ou +</option><option value="2">Urgente</option>
            </Select></div>
            {allTags.length > 0 && (
              <div className="min-w-0 flex-1"><Select className="text-xs" value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} aria-label="Filtrar por etiqueta" title="Filtrar por etiqueta">
                <option value="">Etiqueta</option>
                {allTags.map((t) => <option key={t.id} value={t.id}>{t.scope === 'customer' ? '● ' : ''}{t.name}</option>)}
              </Select></div>
            )}
          </div>
        </div>
        <ul className="flex-1 overflow-y-auto">
          {current.length === 0 && <li className="p-6 text-center text-sm text-slate-400">Nenhuma conversa aqui.</li>}
          {current.map(({ conv: c, call }) => (call ? (
            <li key={call.id}>
              <button onClick={() => setSelectedId(call.id)}
                className={cx('flex w-full gap-3 border-b border-slate-100 px-3 py-3 text-left hover:bg-slate-50', selectedId === call.id && 'bg-brand-50 hover:bg-brand-50')}>
                <Avatar name={call.fromName} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-medium">{call.fromName} → {call.toName}</span>
                    <span className="shrink-0 text-xs text-slate-400">{timeAgo(call.startedAt)}</span>
                  </div>
                  <p className="truncate text-xs text-slate-500">
                    {INTERNAL_CALL_LABEL[call.status]}{call.talkSeconds != null && ` · ${duration(call.talkSeconds)}`}{call.recording && ' · 🎙️ gravada'}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <Badge color="blue">Entre ramais</Badge>
                    <Badge>{call.fromExt} → {call.toExt}</Badge>
                  </div>
                </div>
              </button>
            </li>
          ) : (
            <li key={c.id}>
              <button onClick={() => setSelectedId(c.id)}
                className={cx('flex w-full gap-3 border-b border-slate-100 px-3 py-3 text-left hover:bg-slate-50', selectedId === c.id && 'bg-brand-50 hover:bg-brand-50')}>
                <Avatar name={c.contact.name} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-medium" title={c.customer ? `Cliente: ${c.customer.name}` : undefined}>{c.customer && <span className="mr-1 text-brand-600" aria-label="Cliente cadastrado">●</span>}{c.contact.name}</span>
                    <span className="shrink-0 text-xs text-slate-400">{timeAgo(view === 'queue' ? c.queuedAt : c.lastMessageAt)}</span>
                  </div>
                  <p className="truncate text-xs text-slate-500">{c.lastMessagePreview ?? '—'}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <Badge color="blue">{CHANNEL_LABEL[c.channel.type] ?? 'Webchat'}</Badge>
                    {c.department && <Badge>{c.department.name}</Badge>}
                    {c.priority > 0 && c.status !== 'closed' && <Badge color={c.priority === 2 ? 'red' : 'yellow'}>{PRIORITY_LABEL[c.priority]}</Badge>}
                    {c.sla?.breached && <Badge color="red">SLA estourado</Badge>}
                    {c.status !== 'closed' && c.aiInsights?.urgency === 'alta' && c.priority === 0 && <Badge color="red">Urgente (IA)</Badge>}
                    {c.status !== 'closed' && c.aiInsights?.sentiment === 'negativo' && <Badge color="red">🙁</Badge>}
                    {c.csat?.score != null && <CsatBadge score={c.csat.score} />}
                    {(view === 'all' || view === 'closed') && c.assignedUser && <Badge color="green">{c.assignedUser.name.split(' ')[0]}</Badge>}
                    {view === 'all' && c.status !== 'open' && <Badge color={STATUS_COLOR[c.status]}>{STATUS_LABEL[c.status]}</Badge>}
                    <TagList ids={[...(c.customer?.tagIds ?? []), ...(c.tagIds ?? [])]} tags={allTags} small />
                  </div>
                </div>
              </button>
            </li>
          )))}
        </ul>
      </section>

      {outboundOpen && (
        <OutboundModal channels={channels.filter((c) => c.type === 'whatsapp')} onClose={() => setOutboundOpen(false)}
          onOpen={(id) => { setOutboundOpen(false); setView('mine'); setSelectedId(id); scheduleReload(); }} />
      )}

      {selectedCall || selectedId ? (
        <div className="flex min-w-0 flex-1 flex-col">
          <button type="button" onClick={() => setSelectedId(null)} className="shrink-0 border-b border-slate-200 bg-white px-3 py-2 text-left text-sm font-medium text-brand-700 md:hidden">← Conversas</button>
          <div className="flex min-h-0 min-w-0 flex-1">
            {selectedCall ? (
              <InternalCallPanel key={selectedCall.id} call={selectedCall} />
            ) : (
              <ConversationPanel key={selectedId!} id={selectedId!} onChanged={scheduleReload} onGone={onGone} />
            )}
          </div>
        </div>
      ) : (
        <div className="hidden flex-1 items-center justify-center text-sm text-slate-400 md:flex">Selecione uma conversa</div>
      )}
    </div>
  );
}

/** Ligação entre ramais: não tem conversa nem cliente, só os dados e a gravação. */
function InternalCallPanel({ call }: { call: InternalCallRow }) {
  // O endereço assinado muda a cada atualização da lista: mantém o primeiro para não reiniciar o áudio.
  const [audio, setAudio] = useState(call.recording?.url);
  useEffect(() => { setAudio((cur) => cur ?? call.recording?.url); }, [call.recording]);
  return (
    <section className="flex min-w-0 flex-1 flex-col bg-slate-50">
      <header className="border-b border-slate-200 bg-white px-5 py-3">
        <div className="flex items-center gap-2">
          <h2 className="truncate font-semibold">{call.fromName} → {call.toName}</h2>
          <Badge color={call.status === 'completed' ? 'green' : 'gray'}>{INTERNAL_CALL_LABEL[call.status]}</Badge>
        </div>
        <p className="text-xs text-slate-500">Ligação entre ramais · {call.fromExt} → {call.toExt} · {dateTime(call.startedAt)}</p>
      </header>
      <div className="space-y-3 px-5 py-4 text-sm">
        {call.status === 'completed' ? <p>Conversa de {duration(call.talkSeconds)}.</p> : <p>A ligação não foi completada{call.hangupCause && `: ${call.hangupCause}`}.</p>}
        {audio && (
          <div className="max-w-md rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <div className="mb-1">🎙️ Gravação da ligação</div>
            <audio src={audio} controls className="h-10 w-full" />
          </div>
        )}
        {!audio && call.status === 'completed' && <p className="text-slate-500">Sem gravação.</p>}
      </div>
    </section>
  );
}

function ConversationPanel({ id, onChanged, onGone }: { id: string; onChanged(): void; onGone(): void }) {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const [conv, setConv] = useState<ConversationView | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError] = useState('');
  const [transferOpen, setTransferOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const phone = usePhone();
  const [calling, setCalling] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true); // a lista está "colada" no fim? (para rolar quando uma imagem termina de carregar)

  const reload = useCallback(async () => {
    try {
      const [c, m] = await Promise.all([api.get<ConversationView>(`/conversations/${id}`), api.get<Message[]>(`/conversations/${id}/messages`)]);
      setConv(c);
      setMessages(m);
    } catch {
      onGone(); // perdeu acesso (ex.: transferida para outra pessoa)
    }
  }, [id, onGone]);

  useEffect(() => { void reload(); }, [reload]);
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
          <div className="flex gap-2">
            {canCall && (
              <Button variant="secondary" disabled={calling} title="Ligar para o cliente pelo telefone do painel"
                onClick={async () => { setCalling(true); setError(''); const ok = await phone!.dial({ conversationId: id }); setCalling(false); if (!ok) setError('Não foi possível ligar: veja o aviso no telefone (barra lateral).'); }}>
                📞 Ligar
              </Button>
            )}
            {canAccept && <Button onClick={() => act(() => api.post(`/conversations/${id}/accept`))}>{conv.status === 'open' ? 'Assumir' : 'Atender'}</Button>}
            {canManage && (
              <Select className="w-28 text-sm" value={conv.priority} aria-label="Prioridade" title="Prioridade do atendimento"
                onChange={(e) => act(() => api.patch(`/conversations/${id}/priority`, { priority: Number(e.target.value) }))}>
                {PRIORITY_LABEL.map((l, i) => <option key={l} value={i}>{l}</option>)}
              </Select>
            )}
            {conv.status === 'closed' && !isVoice && (mine || sup) && (
              <Button variant="secondary" onClick={() => act(() => api.post(`/conversations/${id}/reopen`))}>Reabrir</Button>
            )}
            <Button variant="ghost" onClick={() => setEventsOpen(true)} title="Histórico de movimentações">Histórico</Button>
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

      <ContactPanel conv={conv} onSaved={setConv} />

      {eventsOpen && <EventsModal convId={id} onClose={() => setEventsOpen(false)} />}
      {transferOpen && (
        <TransferModal conv={conv} onClose={() => setTransferOpen(false)}
          onDone={() => { setTransferOpen(false); void reload(); onChanged(); }} />
      )}
    </>
  );
}

function Bubble({ m, convId, onMedia }: { m: Message; convId: string; onMedia(media: Message['media']): void }) {
  if (m.senderType === 'system' && m.media) {
    // Gravação de chamada (nota interna com o áudio).
    return (
      <div className="flex justify-center">
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <div className="mb-1">🎙️ {m.body} · {clock(m.createdAt)}</div>
          <Attachment media={m.media} type={m.type} light={false} convId={convId} onMedia={onMedia} />
        </div>
      </div>
    );
  }
  if (m.senderType === 'system') {
    return (
      <div className="flex justify-center">
        <span className="max-w-[80%] whitespace-pre-wrap rounded-full bg-slate-200 px-3 py-1 text-center text-xs text-slate-600">{m.body} · {clock(m.createdAt)}</span>
      </div>
    );
  }
  const fromContact = m.senderType === 'contact';
  const note = m.internal;
  return (
    <div className={cx('flex', fromContact ? 'justify-start' : 'justify-end')}>
      <div className={cx(
        'max-w-[85%] md:max-w-[70%] rounded-2xl px-3.5 py-2 text-sm shadow-sm',
        fromContact && 'rounded-bl-sm bg-white text-slate-900',
        !fromContact && !note && m.senderType === 'agent' && 'rounded-br-sm bg-brand-600 text-on-brand',
        m.senderType === 'bot' && 'rounded-br-sm bg-violet-100 text-violet-950',
        note && 'rounded-br-sm border border-amber-300 bg-amber-50 text-amber-950',
      )}>
        {(note || m.senderType === 'bot' || m.senderType === 'agent') && (
          <div className="mb-0.5 text-[11px] font-semibold opacity-75">
            {note ? `Nota interna · ${m.senderName ?? ''}` : m.senderType === 'bot' ? (m.meta?.ai ? '✨ Assistente IA' : 'Robô') : m.senderName}
          </div>
        )}
        {m.media && <Attachment media={m.media} type={m.type} light={!fromContact && !note && m.senderType === 'agent'} convId={convId} onMedia={onMedia} />}
        {m.type === 'template' && <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide opacity-70">Template · {m.meta?.name}</div>}
        {m.body && <div className="whitespace-pre-wrap break-words">{m.body}</div>}
        {m.meta?.ai && !!m.meta.sources?.length && <div className="mt-1 text-[10px] opacity-70">Fontes: {m.meta.sources.join(' · ')}</div>}
        <div className="mt-0.5 text-right text-[10px] opacity-60">
          {clock(m.createdAt)}
          {m.deliveryStatus === 'failed' && <span className="ml-1 font-semibold text-red-300">· falha no envio</span>}
          {m.deliveryStatus === 'read' && ' · lida'}
        </div>
      </div>
    </div>
  );
}

function Composer({ conv, canReply }: { conv: ConversationView; canReply: boolean }) {
  const conversationId = conv.id;
  const [text, setText] = useState('');
  const [internal, setInternal] = useState(!canReply);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [replies, setReplies] = useState<QuickReply[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [aiNote, setAiNote] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [rewriteOpen, setRewriteOpen] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [undo, setUndo] = useState<string | null>(null);
  const aiEnabled = useAiEnabled(conv.channel.id, 'copilot');
  const fileRef = useRef<HTMLInputElement>(null);

  const isWhatsApp = conv.channel.type === 'whatsapp';
  const isVoice = conv.channel.type === 'voice';
  const isMetaDm = conv.channel.type === 'instagram' || conv.channel.type === 'messenger';
  const sinceInbound = conv.lastInboundAt ? Date.now() - new Date(conv.lastInboundAt).getTime() : Infinity;
  // WhatsApp: 24h (depois só template). Instagram/Messenger: até 7 dias (marcação de atendimento humano).
  const windowOpen = isWhatsApp ? sinceInbound < WHATSAPP_WINDOW_MS : isMetaDm ? sinceInbound < 7 * 24 * 3600_000 : true;
  // Telefone: com o cliente se fala na ligação; aqui ficam só as notas internas (também depois de encerrada).
  const canSendToClient = canReply && windowOpen && !isVoice;

  useEffect(() => { api.get<QuickReply[]>('/quick-replies').then(setReplies).catch(() => {}); }, []);
  // Ao perder a permissão, força nota interna; ao ganhar (ex.: clicou em Atender), volta a falar com o cliente.
  useEffect(() => { setInternal(!canSendToClient); }, [canSendToClient]);

  const slash = text.startsWith('/') && !text.includes(' ') ? text.slice(1).toLowerCase() : null;
  const suggestions = useMemo(() => (slash === null ? [] : replies.filter((r) => r.shortcut.startsWith(slash)).slice(0, 6)), [slash, replies]);

  if (conv.status === 'closed' && !isVoice) return <div className="border-t border-slate-200 bg-white px-5 py-4 text-center text-sm text-slate-500">Atendimento finalizado.</div>;

  async function send() {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError('');
    try {
      await api.post(`/conversations/${conversationId}/messages`, { body, internal });
      setText('');
      setAiNote('');
      setUndo(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function suggest() {
    setSuggesting(true);
    setError('');
    setAiNote('');
    try {
      const r = await api.post<{ reply: string; note: string; sources: string[] }>(`/conversations/${conversationId}/ai/suggest`);
      setText(r.reply);
      setAiNote([r.note, r.sources.length ? `Fontes: ${r.sources.join(', ')}` : ''].filter(Boolean).join(' · '));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSuggesting(false);
    }
  }

  /** Melhora a escrita do rascunho (corrigir, mais cordial...) e guarda o texto anterior para desfazer. */
  async function rewrite(mode: string) {
    const draft = text.trim();
    setRewriteOpen(false);
    if (!draft || rewriting) return;
    setRewriting(true);
    setError('');
    try {
      const r = await api.post<{ text: string }>('/ai/rewrite', { text: draft, mode, conversationId });
      setUndo(text);
      setText(r.text);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRewriting(false);
    }
  }

  async function upload(file: File) {
    setSending(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      if (text.trim()) form.append('caption', text.trim());
      form.append('internal', String(internal));
      await api.upload(`/conversations/${conversationId}/attachments`, form);
      setText('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  return (
    <div className="relative border-t border-slate-200 bg-white p-3">
      {isWhatsApp && canReply && !windowOpen && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>A janela de 24h do WhatsApp está fechada. Para falar com o cliente, envie um template aprovado.</span>
          <Button className="shrink-0 py-1" onClick={() => setTemplateOpen(true)}>Enviar template</Button>
        </div>
      )}
      {isMetaDm && canReply && !windowOpen && (
        <div className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          A Meta só permite responder no {CHANNEL_LABEL[conv.channel.type]} até 7 dias depois da última mensagem do cliente. Aguarde ele escrever de novo.
        </div>
      )}
      {suggestions.length > 0 && (
        <ul className="absolute bottom-full left-3 mb-1 w-96 overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg">
          {suggestions.map((r) => (
            <li key={r.id}>
              <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => setText(r.body)}>
                <span className="text-xs font-semibold text-brand-600">/{r.shortcut}</span>
                <span className="block truncate text-sm text-slate-600">{r.body}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <div className="mb-2"><ErrorText>{error}</ErrorText></div>}
      {undo !== null && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900">
          <span>✨ Texto melhorado pela IA — revise antes de enviar.</span>
          <span className="flex gap-3">
            <button className="font-medium hover:underline" onClick={() => { setText(undo); setUndo(null); }}>Desfazer</button>
            <button className="text-fuchsia-400 hover:text-fuchsia-700" aria-label="Fechar" onClick={() => setUndo(null)}>×</button>
          </span>
        </div>
      )}
      {aiNote && (
        <div className="mb-2 flex items-start justify-between gap-2 rounded-lg bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900">
          <span>✨ Sugestão da IA — revise antes de enviar. {aiNote}</span>
          <button className="text-fuchsia-400 hover:text-fuchsia-700" aria-label="Fechar" onClick={() => setAiNote('')}>×</button>
        </div>
      )}
      <div
        className={cx('rounded-xl border', internal ? 'border-amber-300 bg-amber-50' : 'border-slate-300')}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void upload(f); }}
      >
        <textarea
          value={text}
          onChange={(e) => { setText(e.target.value); if (!e.target.value) setUndo(null); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (suggestions.length === 1 && slash !== null) setText(suggestions[0]!.body);
              else void send();
            }
          }}
          onPaste={(e) => { const f = e.clipboardData.files[0]; if (f) { e.preventDefault(); void upload(f); } }}
          rows={3}
          maxLength={4000}
          placeholder={internal ? 'Nota interna (o cliente não vê)...' : 'Digite sua mensagem... ( / para respostas rápidas, Shift+Enter para nova linha)'}
          className="block w-full resize-none bg-transparent px-3 py-2 text-sm outline-none"
        />
        <div className="flex items-center justify-between gap-2 px-3 pb-2">
          <div className="flex items-center gap-3">
            <label className={cx('flex items-center gap-2 text-xs', canSendToClient ? 'text-slate-600' : 'text-slate-400')}>
              <input type="checkbox" checked={internal} disabled={!canSendToClient} onChange={(e) => setInternal(e.target.checked)} />
              Nota interna
              {isVoice ? <span>(chamada telefônica: registre aqui o que foi tratado)</span> : !canReply && <span>(assuma o atendimento para responder ao cliente)</span>}
            </label>
            {isWhatsApp && canReply && windowOpen && (
              <button className="text-xs font-medium text-brand-600 hover:underline" onClick={() => setTemplateOpen(true)}>Template</button>
            )}
            {aiEnabled && canReply && (
              <button className="text-xs font-medium text-fuchsia-700 hover:underline disabled:opacity-50" disabled={suggesting} onClick={suggest}
                title="A IA lê a conversa e a base de conhecimento e escreve uma sugestão para você revisar">
                {suggesting ? '✨ Pensando...' : '✨ Sugerir resposta'}
              </button>
            )}
            {aiEnabled && (
              <div className="relative">
                <button className="text-xs font-medium text-fuchsia-700 hover:underline disabled:opacity-50" disabled={rewriting || !text.trim()}
                  onClick={() => setRewriteOpen((v) => !v)} title="A IA corrige e melhora o texto que você escreveu, sem mudar o sentido">
                  {rewriting ? '✨ Melhorando...' : '✨ Melhorar ▾'}
                </button>
                {rewriteOpen && (
                  <>
                    <div className="fixed inset-0 z-10" onClick={() => setRewriteOpen(false)} />
                    <ul className="absolute bottom-full left-0 z-20 mb-1 w-48 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
                      {REWRITE_MODES.map((m) => (
                        <li key={m.id}>
                          <button className="block w-full px-3 py-1.5 text-left text-sm hover:bg-slate-50" onClick={() => rewrite(m.id)}>
                            {m.label}<span className="block text-[11px] text-slate-500">{m.hint}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1">
            <input ref={fileRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
              accept="image/jpeg,image/png,image/webp,image/gif,audio/*,video/mp4,video/3gpp,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip" />
            <Button variant="ghost" className="px-2 py-1.5" title="Anexar arquivo (até 16 MB)" aria-label="Anexar arquivo" disabled={sending || (!internal && !canSendToClient)}
              onClick={() => fileRef.current?.click()}>📎</Button>
            <Button onClick={send} disabled={sending || !text.trim()} className="px-4 py-1.5">{sending ? 'Enviando...' : 'Enviar'}</Button>
          </div>
        </div>
      </div>
      {templateOpen && <TemplateModal conv={conv} onClose={() => setTemplateOpen(false)} />}
    </div>
  );
}

const REWRITE_MODES = [
  { id: 'corrigir', label: 'Corrigir', hint: 'ortografia, acentos e pontuação' },
  { id: 'cordial', label: 'Mais cordial', hint: 'mais gentil e acolhedor' },
  { id: 'formal', label: 'Mais formal', hint: 'tom profissional' },
  { id: 'curto', label: 'Mais curto', hint: 'direto ao ponto' },
  { id: 'claro', label: 'Mais claro', hint: 'fácil de entender' },
];

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type MediaOf = NonNullable<Message['media']>;

function Attachment({ media, type, light, convId, onMedia }: { media: MediaOf; type: Message['type']; light: boolean; convId: string; onMedia(m: MediaOf): void }) {
  if (type === 'image') {
    return (
      <a href={media.url} target="_blank" rel="noreferrer" className="mb-1 block">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={media.url} alt={media.fileName} className="max-h-64 max-w-full rounded-lg object-contain" />
      </a>
    );
  }
  if (type === 'audio' || media.mimeType.startsWith('audio/')) {
    return (
      <div className="mb-1 max-w-md">
        <audio controls src={media.url} className="w-64" />
        <Transcript media={media} light={light} convId={convId} onMedia={onMedia} />
      </div>
    );
  }
  if (type === 'video') return <video controls src={media.url} className="mb-1 max-h-64 max-w-full rounded-lg" />;
  return (
    <a href={media.url} target="_blank" rel="noreferrer"
      className={cx('mb-1 flex items-center gap-2 rounded-lg px-3 py-2 text-sm', light ? 'bg-on-brand/15 hover:bg-on-brand/25' : 'bg-slate-100 hover:bg-slate-200')}>
      <span className="text-lg">📄</span>
      <span className="min-w-0"><span className="block truncate font-medium">{media.fileName}</span><span className="text-xs opacity-70">{formatSize(media.size)}</span></span>
    </a>
  );
}

const transcribeOn = new Map<string, Promise<boolean>>();

/** A transcrição está ligada na empresa? (só para mostrar o botão "Transcrever"; a API confere de novo). */
function useTranscriptionOn() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let p = transcribeOn.get('t');
    if (!p) { p = api.get<{ enabled: boolean; copilot: boolean; transcription?: boolean }>('/ai/status').then((v) => !!v.transcription).catch(() => false); transcribeOn.set('t', p); }
    let alive = true;
    void p.then((v) => alive && setOn(v));
    return () => { alive = false; };
  }, []);
  return on;
}

/** Texto do áudio (transcrição automática) ou botão para transcrever. */
function Transcript({ media, light, convId, onMedia }: { media: MediaOf; light: boolean; convId: string; onMedia(m: MediaOf): void }) {
  const t = media.transcript;
  const on = useTranscriptionOn();
  const [err, setErr] = useState('');
  async function go() {
    setErr('');
    try {
      await api.post(`/conversations/${convId}/media/${media.id}/transcribe`);
      onMedia({ ...media, transcript: { status: 'pending', text: null, error: null } });
    } catch (e) { setErr((e as Error).message); }
  }
  const btn = cx('text-[11px] font-medium underline-offset-2 hover:underline', light ? 'text-on-brand' : 'text-brand-600');
  if (t?.status === 'done' && t.text) {
    return (
      <div className={cx('mt-1 rounded-lg px-2.5 py-1.5 text-xs', light ? 'bg-on-brand/15' : 'bg-slate-100 text-slate-700')}>
        <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide opacity-70">📝 Transcrição automática</div>
        <div className="whitespace-pre-wrap break-words">{t.text}</div>
      </div>
    );
  }
  if (t?.status === 'pending') return <div className="mt-1 animate-pulse text-[11px] opacity-75">📝 Transcrevendo o áudio...</div>;
  if (t?.status === 'failed') {
    return (
      <div className="mt-1 text-[11px]">
        <span className="opacity-75">Não foi possível transcrever{t.error ? `: ${t.error}` : ''}. </span>
        {on && <button className={btn} onClick={go}>Tentar de novo</button>}
        {err && <span className="block text-red-500">{err}</span>}
      </div>
    );
  }
  if (!on) return null;
  return (
    <div className="mt-1 text-[11px]">
      <button className={btn} onClick={go}>📝 Transcrever</button>
      {err && <span className="block text-red-500">{err}</span>}
    </div>
  );
}

function useTemplates(channelId: string | null) {
  const [templates, setTemplates] = useState<WaTemplate[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!channelId) return;
    setTemplates(null);
    setError('');
    api.get<WaTemplate[]>(`/channels/${channelId}/templates`).then(setTemplates).catch((e) => setError((e as Error).message));
  }, [channelId]);
  return { templates, error };
}

function TemplatePicker({ templates, value, onChange }: {
  templates: WaTemplate[]; value: { key: string; variables: string[] }; onChange(v: { key: string; variables: string[] }): void;
}) {
  const t = templates.find((x) => `${x.name}|${x.language}` === value.key);
  const count = t ? templateVarCount(t) : 0;
  const preview = t ? templateBody(t).replace(/\{\{(\d+)\}\}/g, (_, n) => value.variables[Number(n) - 1] || `{{${n}}}`) : '';
  return (
    <>
      <Field label="Template aprovado">
        <Select value={value.key} onChange={(e) => onChange({ key: e.target.value, variables: [] })}>
          <option value="">Escolha...</option>
          {templates.map((x) => <option key={`${x.name}|${x.language}`} value={`${x.name}|${x.language}`}>{x.name} ({x.language})</option>)}
        </Select>
      </Field>
      {Array.from({ length: count }, (_, i) => (
        <Field key={i} label={`Variável {{${i + 1}}}`}>
          <Input value={value.variables[i] ?? ''} onChange={(e) => { const v = [...value.variables]; v[i] = e.target.value; onChange({ ...value, variables: v }); }} />
        </Field>
      ))}
      {t && <div className="whitespace-pre-wrap rounded-lg bg-emerald-50 p-3 text-sm text-emerald-950">{preview}</div>}
    </>
  );
}

function TemplateModal({ conv, onClose }: { conv: ConversationView; onClose(): void }) {
  const { templates, error: loadError } = useTemplates(conv.channel.id);
  const [value, setValue] = useState({ key: '', variables: [] as string[] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function send() {
    const [name, language] = value.key.split('|');
    setBusy(true);
    setError('');
    try {
      await api.post(`/conversations/${conv.id}/template`, { name, language, variables: value.variables });
      onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <Modal open title="Enviar template do WhatsApp" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={send} disabled={busy || !value.key}>Enviar</Button></>}>
      {templates === null && !loadError && <p className="text-sm text-slate-500">Carregando templates...</p>}
      <ErrorText>{loadError}</ErrorText>
      {templates && (templates.length ? <TemplatePicker templates={templates} value={value} onChange={setValue} /> : <p className="text-sm text-slate-500">Nenhum template aprovado nesta conta.</p>)}
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}

function OutboundModal({ channels, onClose, onOpen }: { channels: { id: string; name: string }[]; onClose(): void; onOpen(id: string): void }) {
  const [channelId, setChannelId] = useState(channels[0]?.id ?? '');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [departments, setDepartments] = useState<Department[]>([]);
  const [value, setValue] = useState({ key: '', variables: [] as string[] });
  const [error, setError] = useState('');
  const [existing, setExisting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { templates, error: loadError } = useTemplates(channelId || null);

  useEffect(() => { api.get<Department[]>('/departments').then(setDepartments).catch(() => {}); }, []);

  async function start() {
    const [tname, language] = value.key.split('|');
    setBusy(true);
    setError('');
    setExisting(null);
    try {
      const conv = await api.post<ConversationView>('/conversations/outbound', {
        channelId, phone, ...(name.trim() ? { name: name.trim() } : {}), ...(departmentId ? { departmentId } : {}),
        template: { name: tname, language, variables: value.variables },
      });
      onOpen(conv.id);
    } catch (e) {
      setError((e as Error).message);
      const data = (e as ApiError).data as { conversationId?: string } | undefined;
      if (data?.conversationId) setExisting(data.conversationId);
    } finally { setBusy(false); }
  }

  return (
    <Modal open title="Nova conversa pelo WhatsApp" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={start} disabled={busy || !value.key || !phone}>Iniciar conversa</Button></>}>
      <p className="text-xs text-slate-500">Pela regra da Meta, a primeira mensagem de uma conversa iniciada pela empresa precisa ser um template aprovado.</p>
      {channels.length > 1 && (
        <Field label="Número de envio">
          <Select value={channelId} onChange={(e) => { setChannelId(e.target.value); setValue({ key: '', variables: [] }); }}>
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Telefone com DDD" hint="Outro país: comece com + e o código do país."><Input placeholder="5511999998888" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
        <Field label="Nome (opcional)"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      </div>
      <Field label="Setor">
        <Select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
          <option value="">Meu primeiro setor</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </Select>
      </Field>
      {templates === null && !loadError && <p className="text-sm text-slate-500">Carregando templates...</p>}
      <ErrorText>{loadError}</ErrorText>
      {templates && <TemplatePicker templates={templates} value={value} onChange={setValue} />}
      <ErrorText>{error}</ErrorText>
      {existing && <Button variant="secondary" onClick={() => onOpen(existing)}>Abrir conversa em andamento</Button>}
    </Modal>
  );
}

function ContactPanel({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const [form, setForm] = useState({ name: conv.contact.name, email: conv.contact.email ?? '', phone: conv.contact.phone ?? '' });
  const [history, setHistory] = useState<ConversationView[]>([]);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const { user } = useAuth();

  useEffect(() => { setForm({ name: conv.contact.name, email: conv.contact.email ?? '', phone: conv.contact.phone ?? '' }); }, [conv.contact]);
  useEffect(() => { api.get<ConversationView[]>(`/conversations/${conv.id}/history`).then(setHistory).catch(() => {}); }, [conv.id]);

  async function save() {
    setError('');
    try {
      onSaved(await api.patch<ConversationView>(`/conversations/${conv.id}/contact`, form));
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <aside className="hidden w-72 shrink-0 space-y-5 overflow-y-auto border-l border-slate-200 bg-white p-4 xl:block">
      <div className="flex flex-col items-center gap-2 text-center">
        <Avatar name={conv.contact.name} className="h-14 w-14 text-lg" />
        <div className="font-medium">{conv.contact.name}</div>
        <Badge color="blue">{conv.channel.name}</Badge>
      </div>
      <CustomerCard conv={conv} onSaved={onSaved} />
      <ConversationTags conv={conv} onSaved={onSaved} />
      <div className="space-y-3">
        <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="E-mail"><Input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
        <Field label="Telefone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
        <ErrorText>{error}</ErrorText>
        <Button variant="secondary" className="w-full" onClick={save}>{saved ? 'Salvo ✓' : 'Salvar contato'}</Button>
      </div>
      <InsightsPanel conv={conv} onSaved={onSaved} />
      <ReviewPanel conv={conv} />
      <div className="space-y-1 text-xs text-slate-500">
        <div>Aberto em: {dateTime(conv.createdAt)}</div>
        {conv.assignedAt && <div>Atribuído em: {dateTime(conv.assignedAt)}</div>}
        {conv.closedAt && <div>Finalizado em: {dateTime(conv.closedAt)}</div>}
        {conv.csat && (
          <div className="pt-1">
            Pesquisa: {conv.csat.score != null ? <CsatBadge score={conv.csat.score} /> : <span className="italic">aguardando resposta</span>}
            {conv.csat.comment && <p className="mt-1 rounded bg-slate-50 p-1.5 text-slate-600">“{conv.csat.comment}”</p>}
          </div>
        )}
      </div>
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Atendimentos anteriores</h3>
        {history.length === 0 && <p className="text-sm text-slate-400">Nenhum.</p>}
        <ul className="space-y-2">
          {history.map((h) => (
            <li key={h.id} className="rounded-lg border border-slate-200 p-2 text-xs">
              <div className="font-medium">#{h.protocol}</div>
              <div className="text-slate-500">{dateTime(h.createdAt)} · {h.department?.name ?? '—'}</div>
              <div className="text-slate-500">{STATUS_LABEL[h.status]}{h.assignedUser ? ` · ${h.assignedUser.name}` : ''} {h.csat?.score != null && <CsatBadge score={h.csat.score} />}</div>
              {h.aiInsights?.summary && <p className="mt-1 line-clamp-4 text-slate-600" title={h.aiInsights.summary}>✨ {h.aiInsights.summary}</p>}
            </li>
          ))}
        </ul>
      </div>
      {user?.role === 'admin' && (
        <PrivacyActions subject={conv.customer ? { customerId: conv.customer.id } : { contactId: conv.contact.id }}
          name={conv.customer?.name ?? conv.contact.name} />
      )}
    </aside>
  );
}

/** Cliente cadastrado do atendimento: vincular, cadastrar ou trocar; etiquetas permanentes do cliente. */
function CustomerCard({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const { tags } = useTags('customer');
  const [mode, setMode] = useState<'view' | 'search' | 'create' | 'tags'>('view');
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Customer[]>([]);
  const [error, setError] = useState('');
  const c = conv.customer;

  useEffect(() => {
    if (mode !== 'search' || q.trim().length < 2) { setResults([]); return; }
    const t = setTimeout(() => { api.get<{ items: Customer[] }>(`/customers?limit=8&q=${encodeURIComponent(q.trim())}`).then((r) => setResults(r.items)).catch(() => {}); }, 250);
    return () => clearTimeout(t);
  }, [q, mode]);

  async function link(customerId: string | null) {
    setError('');
    try {
      onSaved(await api.put<ConversationView>(`/conversations/${conv.id}/customer`, { customerId }));
      setMode('view');
      setQ('');
    } catch (e) { setError((e as Error).message); }
  }

  async function saveTags(tagIds: string[]) {
    if (!c) return;
    try {
      await api.patch(`/customers/${c.id}`, { tagIds });
      onSaved({ ...conv, customer: { ...c, tagIds } });
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Cliente</h3>
        {c && mode === 'view' && <button className="text-xs text-slate-500 hover:text-slate-800" onClick={() => setMode('search')}>trocar</button>}
      </div>
      {c && mode !== 'search' ? (
        <>
          <div>
            <div className="text-sm font-medium">{c.name}</div>
            {c.document && <div className="font-mono text-xs text-slate-500">{c.document}</div>}
          </div>
          {mode === 'tags'
            ? <><TagPicker scope="customer" value={c.tagIds} onChange={saveTags} /><button className="text-xs text-brand-700" onClick={() => setMode('view')}>concluir</button></>
            : (
              <div className="flex flex-wrap items-center gap-1">
                <TagList ids={c.tagIds} tags={tags} />
                <button className="text-xs text-brand-700 hover:underline" onClick={() => setMode('tags')}>{c.tagIds.length ? 'editar etiquetas' : '+ etiqueta'}</button>
              </div>
            )}
        </>
      ) : mode === 'search' ? (
        <>
          <Input autoFocus placeholder="Nome, CPF/CNPJ ou telefone" value={q} onChange={(e) => setQ(e.target.value)} />
          <ul className="space-y-1">
            {results.map((r) => (
              <li key={r.id}>
                <button className="w-full rounded-md px-2 py-1 text-left text-sm hover:bg-slate-100" onClick={() => link(r.id)}>
                  <div className="font-medium">{r.name}</div>
                  <div className="text-xs text-slate-500">{r.document ?? ''} {r.phone ?? ''}</div>
                </button>
              </li>
            ))}
          </ul>
          <div className="flex justify-between text-xs">
            <button className="text-slate-500" onClick={() => setMode('view')}>cancelar</button>
            {c && <button className="text-red-600" onClick={() => link(null)}>desvincular</button>}
          </div>
        </>
      ) : (
        <>
          <p className="text-xs text-slate-500">Contato sem cadastro. Vincule a um cliente existente ou cadastre.</p>
          <div className="flex gap-1.5">
            <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" onClick={() => setMode('search')}>Buscar</Button>
            <Button className="flex-1 px-2 py-1 text-xs" onClick={() => setMode('create')}>Cadastrar</Button>
          </div>
        </>
      )}
      <ErrorText>{error}</ErrorText>
      {mode === 'create' && (
        <CustomerForm initial={{ name: conv.contact.name, phone: conv.contact.phone ?? '', tagIds: [] }}
          endpoint={`/conversations/${conv.id}/customer`} onClose={() => setMode('view')}
          onSaved={(res) => { setMode('view'); if (res) onSaved(res as ConversationView); }} />
      )}
    </div>
  );
}

/** Etiquetas do atendimento (valem só para esta conversa). */
function ConversationTags({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const { tags } = useTags('conversation');
  const [editing, setEditing] = useState(false);
  if (!tags.length && !conv.tagIds?.length) return null;
  async function save(tagIds: string[]) {
    try { onSaved(await api.put<ConversationView>(`/conversations/${conv.id}/tags`, { tagIds })); } catch (e) { alert((e as Error).message); }
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Etiquetas do atendimento</h3>
        <button className="text-xs text-brand-700 hover:underline" onClick={() => setEditing(!editing)}>{editing ? 'concluir' : 'editar'}</button>
      </div>
      {editing ? <TagPicker scope="conversation" value={conv.tagIds ?? []} onChange={save} />
        : conv.tagIds?.length ? <TagList ids={conv.tagIds} tags={tags} /> : <p className="text-xs text-slate-400">Nenhuma.</p>}
    </div>
  );
}

const aiStatus = new Map<string, Promise<{ enabled: boolean; copilot: boolean }>>();

/** IA ativa e configurada neste canal (o canal pode desligar a IA ou só o copiloto). Uma consulta por canal e sessão. */
function useAiEnabled(channelId: string, what: 'enabled' | 'copilot' = 'enabled') {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let p = aiStatus.get(channelId);
    if (!p) {
      p = api.get<{ enabled: boolean; copilot: boolean }>(`/ai/status?channelId=${channelId}`)
        .catch(() => { aiStatus.delete(channelId); return { enabled: false, copilot: false }; });
      aiStatus.set(channelId, p);
    }
    let alive = true;
    void p.then((v) => alive && setEnabled(!!v[what]));
    return () => { alive = false; };
  }, [channelId, what]);
  return enabled;
}

/** Nota da pesquisa de satisfação (1 a 5). */
function CsatBadge({ score }: { score: number }) {
  return <span title={`Nota ${score} de 5 na pesquisa de satisfação`}><Badge color={score >= 4 ? 'green' : score === 3 ? 'yellow' : 'red'}>{'★'.repeat(score)}{'☆'.repeat(5 - score)}</Badge></span>;
}

const SENTIMENT: Record<string, { label: string; color: 'green' | 'gray' | 'red' }> = {
  positivo: { label: '🙂 Positivo', color: 'green' }, neutro: { label: '😐 Neutro', color: 'gray' }, negativo: { label: '🙁 Negativo', color: 'red' },
};
const URGENCY: Record<string, { label: string; color: 'gray' | 'yellow' | 'red' }> = {
  baixa: { label: 'Urgência baixa', color: 'gray' }, media: { label: 'Urgência média', color: 'yellow' }, alta: { label: 'Urgência alta', color: 'red' },
};

function InsightsPanel({ conv, onSaved }: { conv: ConversationView; onSaved(c: ConversationView): void }) {
  const enabled = useAiEnabled(conv.channel.id);
  const [busy, setBusy] = useState<'' | 'classify' | 'summary'>('');
  const [error, setError] = useState('');
  const ins = conv.aiInsights;
  if (!enabled && !ins) return null;

  async function run(mode: 'classify' | 'summary') {
    setBusy(mode);
    setError('');
    try {
      const aiInsights = await api.post<AiInsights>(`/conversations/${conv.id}/ai/analyze`, { mode });
      onSaved({ ...conv, aiInsights });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-fuchsia-200 bg-fuchsia-50/50 p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-fuchsia-800">✨ Análise da IA</h3>
      {ins?.intent && <div className="text-sm font-medium text-slate-800">{ins.intent}</div>}
      {ins && (ins.sentiment || ins.urgency || ins.tags?.length) ? (
        <div className="flex flex-wrap gap-1">
          {ins.sentiment && SENTIMENT[ins.sentiment] && <Badge color={SENTIMENT[ins.sentiment]!.color}>{SENTIMENT[ins.sentiment]!.label}</Badge>}
          {ins.urgency && URGENCY[ins.urgency] && <Badge color={URGENCY[ins.urgency]!.color}>{URGENCY[ins.urgency]!.label}</Badge>}
          {ins.tags?.map((t) => <Badge key={t} color="purple">#{t}</Badge>)}
        </div>
      ) : null}
      {ins?.summary && <p className="whitespace-pre-wrap text-xs text-slate-700">{ins.summary}</p>}
      {!ins && <p className="text-xs text-slate-500">Ainda sem análise.</p>}
      <ErrorText>{error}</ErrorText>
      {enabled && (
        <div className="flex gap-1">
          <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" disabled={!!busy} onClick={() => run('classify')}>{busy === 'classify' ? 'Analisando...' : 'Classificar'}</Button>
          <Button variant="secondary" className="flex-1 px-2 py-1 text-xs" disabled={!!busy} onClick={() => run('summary')}>{busy === 'summary' ? 'Resumindo...' : ins?.summary ? 'Atualizar resumo' : 'Gerar resumo'}</Button>
        </div>
      )}
    </div>
  );
}

/** Avaliação do atendente pela IA (supervisor vê todas; o atendente vê as próprias, se liberado). */
function ReviewPanel({ conv }: { conv: ConversationView }) {
  const { user } = useAuth();
  const sup = isSupervisor(user?.role);
  const enabled = useAiEnabled(conv.channel.id);
  const [review, setReview] = useState<ConversationReview | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Atendimento finalizado: a avaliação automática chega depois (com a atualização da conversa), então recarrega a cada aviso.
  const reloadKey = conv.status === 'closed' ? conv : conv.id;
  useEffect(() => {
    let alive = true;
    api.get<ConversationReview | null>(`/conversations/${conv.id}/review`).then((r) => alive && setReview(r || null)).catch(() => {});
    return () => { alive = false; };
  }, [conv.id, reloadKey]);
  useEffect(() => { setReview(null); setOpen(false); }, [conv.id]);
  const canRun = sup && enabled && !!conv.assignedUser;
  if (!review && !canRun) return null;

  async function run() {
    setBusy(true);
    setError('');
    try { setReview(await api.post<ConversationReview>(`/conversations/${conv.id}/ai/review`)); setOpen(true); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-2 rounded-lg border border-sky-200 bg-sky-50/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-sky-800">🎯 Avaliação do atendimento</h3>
        {review && <Badge color={scoreColor(review.score)}>{review.score}/100</Badge>}
      </div>
      {review ? (
        <>
          {review.details?.summary && !open && <p className="line-clamp-3 text-xs text-slate-700">{review.details.summary}</p>}
          {!!review.details?.alerts?.length && !open && <p className="text-xs font-medium text-red-700">⚠️ {review.details.alerts.length} alerta(s)</p>}
          {open && <ReviewDetails r={review} />}
          <button className="text-xs font-medium text-sky-700 hover:underline" onClick={() => setOpen((v) => !v)}>{open ? 'Ver menos' : 'Ver detalhes'}</button>
        </>
      ) : <p className="text-xs text-slate-500">{conv.status === 'closed' ? 'Ainda não avaliado.' : 'A avaliação fica pronta ao finalizar (se ativada).'}</p>}
      <ErrorText>{error}</ErrorText>
      {canRun && (
        <Button variant="secondary" className="w-full px-2 py-1 text-xs" disabled={busy} onClick={run}>
          {busy ? 'Avaliando...' : review ? 'Avaliar de novo' : 'Avaliar atendimento'}
        </Button>
      )}
    </div>
  );
}

function TransferModal({ conv, onClose, onDone }: { conv: ConversationView; onClose(): void; onDone(): void }) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [departmentId, setDepartmentId] = useState(conv.department?.id ?? '');
  const [userId, setUserId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
  }, []);

  const eligible = users.filter((u) => (u.active ?? true) && (!departmentId || u.departmentIds.includes(departmentId)) && u.id !== conv.assignedUser?.id);

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await api.post(`/conversations/${conv.id}/transfer`, {
        ...(departmentId ? { departmentId } : {}), ...(userId ? { userId } : {}), ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title="Transferir atendimento" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={submit} disabled={busy || (!departmentId && !userId)}>Transferir</Button></>}>
      <Field label="Setor">
        <Select value={departmentId} onChange={(e) => { setDepartmentId(e.target.value); setUserId(''); }}>
          <option value="">Manter setor atual</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </Select>
      </Field>
      <Field label="Atendente" hint="Deixe em branco para enviar à fila do setor (distribuição automática).">
        <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Fila do setor</option>
          {eligible.map((u) => (
            <option key={u.id} value={u.id}>{u.name} {u.online ? (u.agentStatus === 'available' ? '· disponível' : '· em pausa') : '· offline'}</option>
          ))}
        </Select>
      </Field>
      <Field label="Observação para a equipe (opcional)">
        <Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
