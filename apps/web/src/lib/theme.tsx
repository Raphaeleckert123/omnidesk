'use client';

// Tema do painel: claro, escuro ou automático (segue o sistema), e a animação de cores (efeito RGB).
// A escolha fica salva no navegador. O script THEME_BOOT aplica o tema antes da página aparecer (sem "piscar").
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
interface Prefs { mode: ThemeMode; rgb: boolean }
const KEY = 'omnidesk:tema';

/** Roda no <head>, antes de pintar a página. Mantenha em sincronia com apply() abaixo. */
export const THEME_BOOT = `(function(){try{var p=JSON.parse(localStorage.getItem('${KEY}')||'{}');var m=p.mode||'system';var d=m==='dark'||(m==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);var c=document.documentElement.classList;if(d)c.add('dark');if(p.rgb===false)c.add('no-rgb');}catch(e){}})();`;

function load(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Prefs>;
    return { mode: p.mode === 'light' || p.mode === 'dark' ? p.mode : 'system', rgb: p.rgb !== false };
  } catch {
    return { mode: 'system', rgb: true };
  }
}

function apply(p: Prefs) {
  const dark = p.mode === 'dark' || (p.mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  const c = document.documentElement.classList;
  c.toggle('dark', dark);
  c.toggle('no-rgb', !p.rgb);
}

const Ctx = createContext<{ prefs: Prefs; setMode(m: ThemeMode): void; setRgb(on: boolean): void; dark: boolean } | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<Prefs>({ mode: 'system', rgb: true });
  const [dark, setDark] = useState(false);

  useEffect(() => {
    const p = load();
    setPrefs(p);
    apply(p);
    setDark(document.documentElement.classList.contains('dark'));
    // Transições de cor só depois da primeira pintura (senão a página "anima" ao abrir)
    const t = setTimeout(() => document.documentElement.classList.add('theme-ready'), 50);
    return () => clearTimeout(t);
  }, []);

  // No automático, acompanha a troca do sistema (ex.: modo noturno do Windows/macOS)
  useEffect(() => {
    if (prefs.mode !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => { apply(prefs); setDark(mq.matches); };
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [prefs]);

  const save = useCallback((p: Prefs) => {
    setPrefs(p);
    apply(p);
    setDark(document.documentElement.classList.contains('dark'));
    try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* modo privado */ }
  }, []);

  return (
    <Ctx.Provider value={{ prefs, dark, setMode: (mode) => save({ ...prefs, mode }), setRgb: (rgb) => save({ ...prefs, rgb }) }}>
      {children}
    </Ctx.Provider>
  );
}

export function useTheme() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useTheme fora do ThemeProvider');
  return c;
}
