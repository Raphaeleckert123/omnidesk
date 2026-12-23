'use client';

/**
 * Tela de Atendimentos: lista de conversas (Meus, Fila, Todos, Finalizados) com busca e filtros, alertas de SLA/parado e a conversa aberta ao lado.
 * As peças da conversa ficam em ./_components (veja o comentário de cada arquivo).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { TagList, useTags } from '@/components/tags';
import { Avatar, Badge, Button, cx, Input, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { duration, timeAgo } from '@/lib/format';
import { applyConversation, type ConversationEvent } from '@/lib/inbox-lists';
import { OPEN_EVENT, OPEN_KEY } from '@/lib/phone';
import { useSocketEvent } from '@/lib/socket';
import { playSound } from '@/lib/sounds';
import { CHANNEL_LABEL, INTERNAL_CALL_LABEL, isSupervisor, PRIORITY_LABEL, STATUS_LABEL, type ConversationView, type InternalCallRow } from '@/lib/types';
import { STATUS_COLOR } from './_components/shared';
import { ConversationPanel } from './_components/conversation-panel';
import { InternalCallPanel } from './_components/internal-call-panel';
import { OutboundModal } from './_components/outbound-modal';
import { CsatBadge } from './_components/insights';

type View = 'mine' | 'queue' | 'all' | 'closed';

const VIEWS: { id: View; label: string; supervisorOnly?: boolean }[] = [
  { id: 'mine', label: 'Meus' },
  { id: 'queue', label: 'Fila' },
  { id: 'all', label: 'Todos', supervisorOnly: true },
  { id: 'closed', label: 'Finalizados' },
];

/** Item da lista: atendimento ou ligação entre ramais (só nos finalizados). */
type ListItem = { at: string; conv: ConversationView; call?: undefined } | { at: string; call: InternalCallRow; conv?: undefined };

const matchesCall = (c: InternalCallRow, q: string) => [c.fromName, c.toName, c.fromExt, c.toExt].some((v) => v.toLowerCase().includes(q));

interface AlertRow { kind: 'stalled' | 'sla'; conversationId: string; protocol: string; contactName: string; minutes: number | null; firstResponse: boolean | null }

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
  const lastLoad = useRef(0);
  const seq = useRef(0);
  const whileLoading = useRef<ConversationEvent[]>([]); // avisos que chegaram enquanto o servidor respondia
  const closedOpen = view === 'closed';
  const filtered = !!(search.trim() || tagFilter || flagFilter || prioFilter) || closedOpen;
  const listsRef = useRef(lists);

  const load = useCallback(async () => {
    lastLoad.current = Date.now();
    const mySeq = ++seq.current;
    whileLoading.current = [];
    const views: View[] = ['mine', 'queue', ...(sup ? (['all'] as View[]) : []), ...(closedOpen ? (['closed'] as View[]) : [])];
    const q = (search.trim() ? `&search=${encodeURIComponent(search.trim())}` : '') + (tagFilter ? `&tagId=${tagFilter}` : '') + (flagFilter ? `&flag=${flagFilter}` : '') + (prioFilter ? `&priority=${prioFilter}` : '');
    if (closedOpen) api.get<InternalCallRow[]>('/voice/internal-calls?limit=100').then((r) => setCalls(r.filter((c) => c.endedAt))).catch(() => {});
    const results = await Promise.all(views.map((v) => api.get<ConversationView[]>(`/conversations?view=${v}${q}`).catch(() => null)));
    if (mySeq !== seq.current) return; // já saiu um pedido mais novo
    // Lista que falhou continua como estava, em vez de aparecer vazia.
    let next = { ...listsRef.current };
    views.forEach((v, i) => { const r = results[i]; if (r) next[v] = r; });
    // A resposta pode ser anterior a um aviso que chegou no meio do caminho: aplica de novo por cima.
    if (!filtered && user) for (const ev of whileLoading.current) next = { ...next, ...applyConversation(next, ev, user.id, sup) };
    listsRef.current = next;
    setLists(next);
  }, [search, tagFilter, flagFilter, prioFilter, sup, closedOpen, filtered, user]);

  /** Pede as listas ao servidor: a primeira vez sai logo; seguidas, no máximo uma a cada 2 s. */
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) return;
    reloadTimer.current = setTimeout(() => { reloadTimer.current = null; void loadRef.current(); }, Math.max(250, 2000 - (Date.now() - lastLoad.current)));
  }, []);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => { void load(); }, [load]);
  // Conferência de tempos em tempos (prazos de SLA, algum aviso perdido). O sorteio espalha os pedidos de quem abriu junto.
  useEffect(() => { const t = setInterval(scheduleReload, 60_000 + Math.random() * 30_000); return () => clearInterval(t); }, [scheduleReload]);
  // Aberto a partir do telefone (chamada em curso) ou de um aviso do navegador: seleciona a conversa.
  useEffect(() => {
    const open = (id: string | null) => { if (id) { setSelectedId(id); sessionStorage.removeItem(OPEN_KEY); } };
    // ?c=ID: a janela foi aberta por um aviso do navegador.
    const fromLink = new URLSearchParams(window.location.search).get('c');
    if (fromLink) window.history.replaceState(null, '', '/inbox');
    open(fromLink ?? sessionStorage.getItem(OPEN_KEY));
    const onOpen = (e: Event) => open((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);
  useEffect(() => { api.get<{ id: string; type: string; name: string }[]>('/channels/active').then(setChannels).catch(() => {}); }, []);
  const hasWhatsApp = channels.some((c) => c.type === 'whatsapp');
  useEffect(() => { document.title = lists.mine.length ? `(${lists.mine.length}) OmniDesk` : 'OmniDesk'; }, [lists.mine.length]);

  // O aviso em tempo real já traz a conversa: atualiza as listas aqui mesmo. Com filtro ligado, quem filtra é o servidor.
  useSocketEvent<ConversationEvent>('conversation', useCallback((ev) => {
    whileLoading.current.push(ev);
    const next = filtered || !user ? null : applyConversation(listsRef.current, ev, user.id, sup);
    if (!next) { scheduleReload(); return; }
    listsRef.current = { ...listsRef.current, ...next };
    setLists(listsRef.current);
  }, [filtered, user, sup, scheduleReload]));
  // Mensagem do robô ou do sistema pode vir sem o aviso da conversa.
  useSocketEvent<{ message: { senderType: string } }>('message', useCallback(({ message }) => {
    if (message.senderType === 'bot' || message.senderType === 'system') scheduleReload();
  }, [scheduleReload]));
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
              <button key={v.id} onClick={() => setView(v.id)}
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
