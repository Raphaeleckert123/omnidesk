'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { recentShortage, type EnginesState } from '@/lib/engines';

const EVERY_MS = 2 * 60_000;
const SEEN = 'omnidesk:server-notice';

/** Aviso a quem administra o servidor: o movimento chegou no limite da máquina. Fechar vale até a próxima vez. */
export function ServerNotice() {
  const [state, setState] = useState<EnginesState | null>(null);
  const [seen, setSeen] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined, gone = false;
    try { setSeen(Number(localStorage.getItem(SEEN)) || 0); } catch { /* sem armazenamento */ }
    const load = () => api.get<{ state: EnginesState | null }>('/engines').then((r) => { if (!gone) setState(r.state); }).catch(() => {});
    api.get<{ canView: boolean }>('/engines/access').then((r) => {
      if (!r.canView || gone) return;
      void load();
      timer = setInterval(load, EVERY_MS);
    }).catch(() => {});
    return () => { gone = true; if (timer) clearInterval(timer); };
  }, []);
  const short = recentShortage(state);
  // A mesma falta se repete enquanto o movimento está alto: fechou, só volta depois de uma hora sem faltar.
  if (!short || short.at - seen < 3_600_000) return null;
  const close = () => { setSeen(short.at); try { localStorage.setItem(SEEN, String(short.at)); } catch { /* sem armazenamento */ } };
  return (
    <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <p>O movimento chegou no limite do servidor. Hora de aumentar a máquina.</p>
      <div className="mt-1 flex gap-3 font-medium">
        <Link href="/admin/server" className="underline">Ver</Link>
        <button type="button" className="underline" onClick={close}>Entendi</button>
      </div>
    </div>
  );
}
