'use client';

/**
 * Histórico do cliente dentro de um atendimento: atendimentos anteriores (todos os canais), pesquisa em tudo o que já foi dito e leitura da conversa antiga, com gravações e anexos.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, cx, ErrorText, Input, Modal } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { CHANNEL_LABEL, STATUS_LABEL, type ConversationView, type Message } from '@/lib/types';
import { CsatBadge } from './insights';
import { Bubble } from './message-bubble';

/** Atendimento anterior; `canOpen` falso = o usuário não tem permissão de ler o histórico. */
export type PastConversation = ConversationView & { canOpen: boolean };

interface Hit {
  messageId: string; conversationId: string; protocol: string; channelType: string; at: string; current: boolean;
  senderType: Message['senderType']; senderName: string | null; internal: boolean; audio: boolean; where: 'text' | 'transcript' | 'file';
  pre?: string; hit?: string; post?: string;
}
interface SearchPage { items: Hit[]; next: string | null; searchedUntil: string | null }
interface ReadPage { conversation: ConversationView; messages: Message[]; hasBefore: boolean | null; hasAfter: boolean | null }
export interface OpenAt { id: string; messageId?: string }

const day = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });

export function PastCard({ h, active, onOpen }: { h: PastConversation; active?: boolean; onOpen(): void }) {
  return (
    <button type="button" disabled={!h.canOpen} onClick={onOpen} title={h.canOpen ? 'Abrir a conversa' : 'Sem permissão para ler o histórico deste cliente'}
      className={cx('w-full rounded-lg border p-2 text-left text-xs', active ? 'border-brand-600 bg-brand-50' : 'border-slate-200', h.canOpen ? 'hover:border-brand-600' : 'cursor-not-allowed opacity-70')}>
      <div className="font-medium">#{h.protocol} · {CHANNEL_LABEL[h.channel.type] ?? h.channel.type}</div>
      <div className="text-slate-500">{dateTime(h.createdAt)} · {h.department?.name ?? '—'}</div>
      <div className="text-slate-500">{STATUS_LABEL[h.status]}{h.assignedUser ? ` · ${h.assignedUser.name}` : ''} {h.csat?.score != null && <CsatBadge score={h.csat.score} />}</div>
      {h.aiInsights?.summary
        ? <p className="mt-1 line-clamp-4 text-slate-600" title={h.aiInsights.summary}>✨ {h.aiInsights.summary}</p>
        : h.lastMessagePreview && <p className="mt-1 line-clamp-2 text-slate-600">{h.lastMessagePreview}</p>}
    </button>
  );
}

const WHO: Record<Message['senderType'], string> = { contact: 'Cliente', agent: 'Atendente', bot: 'Robô', system: 'Sistema' };

function HitCard({ h, active, onOpen }: { h: Hit; active: boolean; onOpen(): void }) {
  return (
    <button type="button" onClick={onOpen}
      className={cx('w-full rounded-lg border p-2 text-left text-xs hover:border-brand-600', active ? 'border-brand-600 bg-brand-50' : 'border-slate-200')}>
      <div className="flex justify-between gap-2 text-slate-500">
        <span>{h.senderType === 'agent' ? h.senderName ?? WHO.agent : WHO[h.senderType]}{h.internal ? ' · nota interna' : ''}</span>
        <span className="shrink-0">{dateTime(h.at)}</span>
      </div>
      <p className="mt-0.5 break-words text-slate-800">
        {h.where === 'transcript' && '🎙️ '}{h.where === 'file' && '📎 '}
        {h.pre}<mark className="rounded bg-amber-200 px-0.5 text-amber-950">{h.hit}</mark>{h.post}
      </p>
      <div className="mt-0.5 text-slate-500">{h.current ? 'Neste atendimento' : `#${h.protocol}`} · {CHANNEL_LABEL[h.channelType] ?? h.channelType}</div>
    </button>
  );
}

export function HistoryModal({ conv, start, onClose }: { conv: ConversationView; start?: OpenAt | null; onClose(): void }) {
  const [open, setOpen] = useState<OpenAt | null>(start ?? null);
  const [list, setList] = useState<PastConversation[] | null>(null);
  const [moreList, setMoreList] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [until, setUntil] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const turn = useRef(0);
  const base = `/conversations/${conv.id}/history`;
  const term = q.trim();

  const loadList = useCallback(async (before?: string) => {
    try {
      const rows = await api.get<PastConversation[]>(`${base}${before ? `?before=${encodeURIComponent(before)}` : ''}`);
      setList((prev) => (before ? [...(prev ?? []), ...rows] : rows));
      setMoreList(rows.length === 20);
    } catch (e) { setError((e as Error).message); setList((prev) => prev ?? []); }
  }, [base]);
  useEffect(() => { void loadList(); }, [loadList]);

  // A API procura em partes (as mensagens são cifradas): sem resultado ainda, segue sozinho para as mais antigas.
  const search = useCallback(async (text: string, from: string | null) => {
    const mine = ++turn.current;
    setBusy(true); setError('');
    if (!from) { setHits([]); setNext(null); setUntil(null); }
    try {
      let cursor = from;
      for (let i = 0; i < 40; i++) {
        const r = await api.get<SearchPage>(`${base}/search?q=${encodeURIComponent(text)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (mine !== turn.current) return;
        cursor = r.next;
        setNext(r.next); setUntil(r.searchedUntil);
        if (r.items.length) setHits((prev) => [...prev, ...r.items]);
        if (r.items.length || !r.next) break;
      }
    } catch (e) { if (mine === turn.current) setError((e as Error).message); }
    if (mine === turn.current) setBusy(false);
  }, [base]);
  useEffect(() => {
    if (term.length < 2) { turn.current++; setHits([]); setNext(null); setBusy(false); return; }
    const t = setTimeout(() => void search(term, null), 350);
    return () => clearTimeout(t);
  }, [term, search]);

  return (
    <Modal open size="xl" title={`Histórico de ${conv.customer?.name ?? conv.contact.name}`} onClose={onClose}>
      <div className="flex h-[70vh] gap-4">
        <div className={cx('w-full flex-col gap-2 md:flex md:w-80 md:shrink-0', open ? 'hidden' : 'flex')}>
          <Input autoFocus type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Procurar em todas as conversas" aria-label="Procurar em todas as conversas" />
          <ErrorText>{error}</ErrorText>
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" aria-live="polite">
            {term.length >= 2 ? (
              <>
                {hits.map((h) => <HitCard key={h.messageId} h={h} active={open?.messageId === h.messageId} onOpen={() => setOpen({ id: h.conversationId, messageId: h.messageId })} />)}
                {busy && <p className="animate-pulse text-xs text-slate-500">Procurando{until ? ` em ${new Date(until).toLocaleDateString('pt-BR')}` : ''}...</p>}
                {!busy && !hits.length && !next && !error && <p className="text-sm text-slate-500">Nada encontrado nas mensagens, transcrições e nomes de arquivos deste cliente.</p>}
                {!busy && next && <Button variant="secondary" className="w-full" onClick={() => void search(term, next)}>Procurar nas mais antigas</Button>}
              </>
            ) : (
              <>
                {list === null && <p className="text-sm text-slate-500">Carregando...</p>}
                {list?.length === 0 && <p className="text-sm text-slate-500">Este é o primeiro atendimento deste cliente.</p>}
                {list?.map((h) => <PastCard key={h.id} h={h} active={open?.id === h.id} onOpen={() => setOpen({ id: h.id })} />)}
                {moreList && list && <Button variant="secondary" className="w-full" onClick={() => void loadList(list.at(-1)!.createdAt)}>Ver mais antigos</Button>}
              </>
            )}
          </div>
        </div>
        <div className={cx('min-w-0 flex-1 flex-col md:flex', open ? 'flex' : 'hidden')}>
          {open
            ? <Reader key={`${open.id}:${open.messageId ?? ''}`} base={base} at={open} onBack={() => setOpen(null)} />
            : <p className="m-auto max-w-xs text-center text-sm text-slate-500">Escolha um atendimento ou procure uma palavra, um número de acordo ou o nome de um arquivo.</p>}
        </div>
      </div>
    </Modal>
  );
}

function Reader({ base, at, onBack }: { base: string; at: OpenAt; onBack(): void }) {
  const [page, setPage] = useState<ReadPage | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const url = `${base}/${at.id}/messages`;

  useEffect(() => {
    let alive = true;
    api.get<ReadPage>(`${url}${at.messageId ? `?around=${at.messageId}` : ''}`).then((r) => alive && setPage(r)).catch((e) => alive && setError((e as Error).message));
    return () => { alive = false; };
  }, [url, at.messageId]);
  const loaded = !!page;
  useEffect(() => {
    if (!loaded) return;
    if (target.current) target.current.scrollIntoView({ block: 'center' });
    else if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [loaded]);

  async function more(dir: 'before' | 'after') {
    if (!page?.messages.length) return;
    setError('');
    const el = box.current, fromEnd = el ? el.scrollHeight - el.scrollTop : 0;
    try {
      const ref = dir === 'before' ? page.messages[0].id : page.messages.at(-1)!.id;
      const r = await api.get<ReadPage>(`${url}?${dir}=${ref}`);
      setPage(dir === 'before' ? { ...page, messages: [...r.messages, ...page.messages], hasBefore: r.hasBefore } : { ...page, messages: [...page.messages, ...r.messages], hasAfter: r.hasAfter });
      // Mensagens entrando em cima não podem empurrar o que a pessoa está lendo.
      if (dir === 'before') requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - fromEnd; });
    } catch (e) { setError((e as Error).message); }
  }

  const c = page?.conversation;
  return (
    <>
      <div className="flex items-start gap-2 border-b border-slate-200 pb-2">
        <button type="button" className="shrink-0 text-sm text-brand-700 md:hidden" onClick={onBack}>← Voltar</button>
        {c && (
          <div className="min-w-0 text-xs text-slate-500">
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-900">#{c.protocol} <Badge color="blue">{c.channel.name}</Badge></div>
            {dateTime(c.createdAt)}{c.closedAt ? ` até ${dateTime(c.closedAt)}` : ` · ${STATUS_LABEL[c.status]}`} · {c.department?.name ?? 'Sem setor'}{c.assignedUser ? ` · ${c.assignedUser.name}` : ''}
          </div>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      <div ref={box} className="min-h-0 flex-1 space-y-2 overflow-y-auto rounded-b-lg bg-slate-50 px-3 py-3">
        {!page && !error && <p className="text-sm text-slate-500">Carregando...</p>}
        {page?.messages.length === 0 && <p className="text-sm text-slate-500">Sem mensagens: o conteúdo pode ter sido apagado pelo prazo de guarda.</p>}
        {page?.hasBefore && <div className="text-center"><Button variant="ghost" onClick={() => void more('before')}>Mensagens anteriores</Button></div>}
        {page?.messages.map((m, i) => (
          <Fragment key={m.id}>
            {(i === 0 || day(page.messages[i - 1].createdAt) !== day(m.createdAt)) && <div className="py-1 text-center text-[11px] font-medium text-slate-500">{day(m.createdAt)}</div>}
            <div ref={m.id === at.messageId ? target : undefined} className={cx(m.id === at.messageId && 'rounded-2xl outline-2 outline-offset-4 outline-amber-400')}>
              <Bubble m={m} convId={at.id} readOnly onMedia={() => {}} />
            </div>
          </Fragment>
        ))}
        {page?.hasAfter && <div className="text-center"><Button variant="ghost" onClick={() => void more('after')}>Mensagens seguintes</Button></div>}
      </div>
    </>
  );
}
