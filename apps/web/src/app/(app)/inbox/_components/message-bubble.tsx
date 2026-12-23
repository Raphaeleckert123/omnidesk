'use client';

/**
 * Uma mensagem na conversa: balão, anexos (imagem, áudio, vídeo, documento, ligação) e a transcrição de áudio feita pela IA.
 */
import { useEffect, useState } from 'react';
import { cx } from '@/components/ui';
import { api } from '@/lib/api';
import { clock } from '@/lib/format';
import { type Message } from '@/lib/types';

/** `readOnly`: conversa antiga aberta pelo histórico (mostra a transcrição pronta, sem pedir uma nova). */
export function Bubble({ m, convId, onMedia, readOnly }: { m: Message; convId: string; onMedia(media: Message['media']): void; readOnly?: boolean }) {
  if (m.senderType === 'system' && m.media) {
    // Gravação de chamada (nota interna com o áudio).
    return (
      <div className="flex justify-center">
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <div className="mb-1">🎙️ {m.body} · {clock(m.createdAt)}</div>
          <Attachment media={m.media} type={m.type} light={false} convId={convId} onMedia={onMedia} readOnly={readOnly} />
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
        {m.media && <Attachment media={m.media} type={m.type} light={!fromContact && !note && m.senderType === 'agent'} convId={convId} onMedia={onMedia} readOnly={readOnly} />}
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

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export type MediaOf = NonNullable<Message['media']>;

export function Attachment({ media, type, light, convId, onMedia, readOnly }: { media: MediaOf; type: Message['type']; light: boolean; convId: string; onMedia(m: MediaOf): void; readOnly?: boolean }) {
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
        {(!readOnly || media.transcript?.status === 'done') && <Transcript media={media} light={light} convId={convId} onMedia={onMedia} />}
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

export const transcribeOn = new Map<string, Promise<boolean>>();

/** A transcrição está ligada na empresa? (só para mostrar o botão "Transcrever"; a API confere de novo). */
export function useTranscriptionOn() {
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
export function Transcript({ media, light, convId, onMedia }: { media: MediaOf; light: boolean; convId: string; onMedia(m: MediaOf): void }) {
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
