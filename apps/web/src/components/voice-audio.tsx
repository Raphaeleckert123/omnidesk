'use client';

import { useEffect, useRef, useState } from 'react';
import { Button, ErrorText } from '@/components/ui';
import { api, getAccessToken, refreshSession } from '@/lib/api';
import { dateTime } from '@/lib/format';

/** Baixa o áudio já convertido (o mesmo que o cliente ouve); o token não vai pela URL. */
async function fetchAudio(path: string): Promise<string> {
  const get = () => fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getAccessToken()}` }, credentials: 'same-origin' });
  let res = await get();
  if (res.status === 401 && (await refreshSession())) res = await get();
  if (!res.ok) throw new Error('Não consegui abrir o áudio.');
  return URL.createObjectURL(await res.blob());
}

/**
 * Áudios gravados por pessoa (locutor, dublagem, avisos da equipe): enviar, ouvir e remover.
 * `base` é o canal (/voice/channels/:id) ou a fila (/voice/queues/:id).
 */
export function AudioList({ base, labels, sent, onChange }: { base: string; labels: Record<string, string>; sent: Record<string, string>; onChange(): void }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState<{ name: string; url: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const target = useRef('');
  useEffect(() => () => { if (playing) URL.revokeObjectURL(playing.url); }, [playing]);

  async function run(name: string, action: () => Promise<unknown>, changes = true) {
    setBusy(name);
    setError('');
    try {
      await action();
      if (changes) {
        setPlaying(null);
        onChange();
      }
    } catch (e) { setError((e as Error).message); } finally {
      setBusy('');
      if (input.current) input.current.value = '';
    }
  }
  const send = (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return run(target.current, () => api.upload(`${base}/prompts/${target.current}`, fd));
  };

  return (
    <div className="space-y-2">
      <ul className="divide-y divide-slate-100 text-sm">
        {Object.entries(labels).map(([name, label]) => (
          <li key={name} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <div>{label}</div>
              <div className="text-xs text-slate-500">{sent[name] ? `Enviado em ${dateTime(sent[name])}` : 'Não enviado'}</div>
            </div>
            {playing?.name === name && <audio src={playing.url} controls autoPlay className="h-8 w-52" />}
            <div className="flex shrink-0 gap-1">
              {sent[name] && playing?.name !== name && (
                <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy}
                  onClick={() => run(name, async () => setPlaying({ name, url: await fetchAudio(`${base}/prompts/${name}`) }), false)}>▶ Ouvir</Button>
              )}
              <Button variant="secondary" className="px-2 py-1 text-xs" disabled={!!busy}
                onClick={() => { target.current = name; input.current?.click(); }}>{busy === name ? 'Aguarde...' : sent[name] ? 'Trocar' : 'Enviar'}</Button>
              {sent[name] && (
                <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!!busy}
                  onClick={() => { if (confirm(`Remover o áudio "${label}"?`)) void run(name, () => api.del(`${base}/prompts/${name}`)); }}>Remover</Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <input ref={input} type="file" accept=".wav,audio/wav,audio/x-wav" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void send(f); }} />
      <p className="text-xs text-slate-500">Envie o arquivo .wav como saiu da gravação (estúdio ou celular, mono ou estéreo, até 30 MB): o sistema converte para o formato de telefone.</p>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
