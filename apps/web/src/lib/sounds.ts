'use client';

// Avisos sonoros do painel, gerados no navegador (sem arquivos de áudio).
// O navegador só libera som depois que a pessoa clica ou digita na página; até lá os sons ficam em silêncio.

export type SoundKind = 'queue' | 'message' | 'assigned';

/** Notas de cada aviso: [frequência em Hz, início em s, duração em s]. */
const PATTERNS: Record<SoundKind, [number, number, number][]> = {
  // Conversa nova na fila: duas notas subindo, bem perceptível
  queue: [[660, 0, 0.16], [880, 0.18, 0.22]],
  // Mensagem do cliente num atendimento seu: uma nota curta e suave
  message: [[1046, 0, 0.12]],
  // Conversa atribuída a você: três notas subindo
  assigned: [[660, 0, 0.12], [830, 0.14, 0.12], [990, 0.28, 0.2]],
};

const VOLUME: Record<SoundKind, number> = { queue: 0.12, message: 0.07, assigned: 0.12 };
const STORAGE_KEY = 'omnidesk:sons';

let ctx: AudioContext | null = null;
const lastPlayed: Partial<Record<SoundKind, number>> = {};

function audio(): AudioContext | null {
  if (typeof window === 'undefined' || !('AudioContext' in window)) return null;
  ctx ??= new AudioContext();
  return ctx;
}

/** Libera o áudio no primeiro clique/tecla (exigência dos navegadores). Chame uma vez ao montar o painel. */
export function unlockAudioOnGesture() {
  const unlock = () => {
    void audio()?.resume();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
  return unlock;
}

export interface SoundPrefs { queue: boolean; message: boolean }

export function loadSoundPrefs(): SoundPrefs {
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<SoundPrefs>;
    return { queue: p.queue !== false, message: p.message !== false };
  } catch {
    return { queue: true, message: true };
  }
}

export function saveSoundPrefs(p: SoundPrefs) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(p)); } catch { /* modo privado */ }
}

/** Toca um aviso. Vários eventos juntos (ex.: rajada de mensagens) viram um som só. */
export function playSound(kind: SoundKind) {
  const now = Date.now();
  if (now - (lastPlayed[kind] ?? 0) < 1500) return;
  lastPlayed[kind] = now;
  const c = audio();
  if (!c || c.state !== 'running') return;
  try {
    for (const [freq, start, dur] of PATTERNS[kind]) {
      const t = c.currentTime + start;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(VOLUME[kind], t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(c.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    }
  } catch { /* navegador sem áudio */ }
}
