'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { Tag, TagScope } from '@/lib/types';
import { cx } from './ui';

let cache: { at: number; list: Tag[] } | null = null;
const subscribers = new Set<(l: Tag[]) => void>();

/** Etiquetas da empresa (cache de 30 s compartilhado entre telas). */
export function useTags(scope?: TagScope) {
  const [list, setList] = useState<Tag[]>(cache?.list ?? []);
  const reload = useCallback(async () => {
    const l = await api.get<Tag[]>('/tags').catch(() => null);
    if (!l) return;
    cache = { at: Date.now(), list: l };
    subscribers.forEach((fn) => fn(l));
  }, []);
  useEffect(() => {
    subscribers.add(setList);
    if (!cache || Date.now() - cache.at > 30_000) void reload();
    return () => { subscribers.delete(setList); };
  }, [reload]);
  return { tags: scope ? list.filter((t) => t.scope === scope) : list, all: list, reload };
}

/** Cor do texto que dá contraste com o fundo da etiqueta. */
function ink(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#0f172a' : '#ffffff';
}

export function TagChip({ tag, onRemove, small }: { tag: Tag; onRemove?: () => void; small?: boolean }) {
  return (
    <span className={cx('inline-flex max-w-full items-center gap-1 rounded-full font-medium', small ? 'px-1.5 py-px text-[10px]' : 'px-2 py-0.5 text-xs')}
      style={{ backgroundColor: tag.color, color: ink(tag.color) }} title={tag.scope === 'customer' ? `Etiqueta do cliente (permanente): ${tag.name}` : `Etiqueta do atendimento: ${tag.name}`}>
      {tag.scope === 'customer' && <span aria-hidden>●</span>}
      <span className="truncate">{tag.name}</span>
      {onRemove && <button type="button" onClick={onRemove} className="-mr-0.5 leading-none opacity-70 hover:opacity-100" aria-label={`Remover ${tag.name}`}>×</button>}
    </span>
  );
}

export function TagList({ ids, tags, small }: { ids: string[] | undefined; tags: Tag[]; small?: boolean }) {
  const list = (ids ?? []).map((id) => tags.find((t) => t.id === id)).filter((t): t is Tag => !!t);
  if (!list.length) return null;
  return <span className="flex flex-wrap gap-1">{list.map((t) => <TagChip key={t.id} tag={t} small={small} />)}</span>;
}

/** Escolha de etiquetas (lista de botões liga/desliga). */
export function TagPicker({ scope, value, onChange, disabled }: { scope: TagScope; value: string[]; onChange(ids: string[]): void; disabled?: boolean }) {
  const { tags } = useTags(scope);
  if (!tags.length) {
    return <p className="text-xs text-slate-500">Nenhuma etiqueta de {scope === 'customer' ? 'cliente' : 'atendimento'}. Crie em Configurações → Etiquetas.</p>;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((t) => {
        const on = value.includes(t.id);
        return (
          <button key={t.id} type="button" disabled={disabled} aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== t.id) : [...value, t.id])}
            className={cx('rounded-full border px-2 py-0.5 text-xs font-medium transition disabled:opacity-60', on ? 'border-transparent' : 'border-slate-300 bg-white text-slate-600 hover:border-slate-400')}
            style={on ? { backgroundColor: t.color, color: ink(t.color) } : undefined}>
            {on ? '✓ ' : ''}{t.name}
          </button>
        );
      })}
    </div>
  );
}

export function invalidateTags() { cache = null; }
