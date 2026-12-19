'use client';

/**
 * Detalhes de uma ligação entre ramais (aparece nos finalizados): participantes, duração e gravação.
 */
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui';
import { dateTime, duration } from '@/lib/format';
import { INTERNAL_CALL_LABEL, type InternalCallRow } from '@/lib/types';

/** Ligação entre ramais: não tem conversa nem cliente, só os dados e a gravação. */
export function InternalCallPanel({ call }: { call: InternalCallRow }) {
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
