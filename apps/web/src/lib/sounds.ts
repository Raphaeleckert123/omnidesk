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

// ---- Tons do teclado do telefone (DTMF: duas frequências por tecla, como num telefone de verdade) ----
const DTMF_ROW = [697, 770, 852, 941];
const DTMF_COL = [1209, 1336, 1477];
const DTMF_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const KEYTONE_KEY = 'omnidesk:tons-teclado';

export function keyTonesEnabled(): boolean {
  try { return localStorage.getItem(KEYTONE_KEY) !== '0'; } catch { return true; }
}
export function setKeyTonesEnabled(on: boolean) {
  try { localStorage.setItem(KEYTONE_KEY, on ? '1' : '0'); } catch { /* modo privado */ }
}

/** Toca o tom de uma tecla do telefone (0-9, * e #), curto, só no fone de quem digita. */
export function playDtmf(key: string) {
  const i = DTMF_KEYS.indexOf(key);
  if (i < 0 || !keyTonesEnabled()) return;
  const c = audio();
  if (!c) return;
  void c.resume();
  try {
    const t = c.currentTime;
    const gain = c.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.06, t + 0.008);
    gain.gain.setValueAtTime(0.06, t + 0.1);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
    gain.connect(c.destination);
    for (const f of [DTMF_ROW[Math.floor(i / 3)]!, DTMF_COL[i % 3]!]) {
      const osc = c.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      osc.connect(gain);
      osc.start(t);
      osc.stop(t + 0.16);
    }
  } catch { /* navegador sem áudio */ }
}
