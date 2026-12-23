'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useReconnected, useSocketEvent } from '@/lib/socket';

/** Aviso ao administrador: telefone de mesa registrou de um endereço diferente do habitual. */
export function DeskMovedNotice() {
  const [moved, setMoved] = useState<{ userId: string; name: string }[]>([]);
  const load = useCallback(() => { api.get<{ userId: string; name: string }[]>('/voice/devices/moved').then(setMoved).catch(() => {}); }, []);
  useEffect(load, [load]);
  useSocketEvent('desk_phones', load);
  useReconnected(load);
  if (!moved.length) return null;
  return (
    <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <p>{moved.length === 1 ? `O telefone de mesa de ${moved[0]!.name} mudou de endereço na rede.` : `${moved.length} telefones de mesa mudaram de endereço na rede.`}</p>
      <Link href="/admin/voice#ramais" className="mt-1 inline-block font-medium underline">Conferir</Link>
    </div>
  );
}
