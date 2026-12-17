import { randomBytes } from 'node:crypto';
import { safeFetch } from '../common/safe-fetch.js';
import type { TranscriptionSettings } from '../entities/tenant.entity.js';
import { AiError } from './providers.js';

/**
 * Transcrição de áudio pelo formato /audio/transcriptions (o do Whisper da OpenAI), que também é oferecido pela Groq
 * e por servidores locais (whisper.cpp, faster-whisper-server, Speaches, LocalAI...). Com um servidor local, o áudio
 * não sai da rede da empresa.
 */
export interface TranscriptionProvider {
  id: TranscriptionSettings['provider'];
  label: string;
  baseUrl?: string;
  models: string[];
  needsKey: boolean;
  hint: string;
}

export const TRANSCRIPTION_PROVIDERS: Record<TranscriptionSettings['provider'], TranscriptionProvider> = {
  openai: {
    id: 'openai', label: 'OpenAI (Whisper)', baseUrl: 'https://api.openai.com/v1', needsKey: true, models: ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'],
    hint: 'Chave em platform.openai.com.',
  },
  groq: {
    id: 'groq', label: 'Groq (Whisper rápido)', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, models: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    hint: 'Chave em console.groq.com.',
  },
  local: {
    id: 'local', label: 'Servidor local (whisper.cpp, faster-whisper, Speaches...)', needsKey: false, models: [],
    hint: 'O áudio não sai da sua rede. Libere o endereço em AI_ALLOWED_PRIVATE_HOSTS no servidor.',
  },
  custom: { id: 'custom', label: 'Outra API compatível', needsKey: true, models: [], hint: 'Qualquer serviço com o endpoint /audio/transcriptions.' },
};

export const DEFAULT_TRANSCRIPTION: TranscriptionSettings = {
  enabled: false, provider: 'openai', model: 'whisper-1', baseUrl: null, language: 'pt', autoAudio: true, autoCalls: true, monthlyMinutes: 0, apiKeyEnc: null,
};

export const transcriptionOf = (raw?: Partial<TranscriptionSettings> | null): TranscriptionSettings => ({ ...DEFAULT_TRANSCRIPTION, ...(raw ?? {}) });

/** Limite de envio da maioria das APIs (25 MB); fica uma folga. */
const MAX_UPLOAD = 24 * 1024 * 1024;

export interface TranscribeConfig { provider: TranscriptionSettings['provider']; model: string; baseUrl: string | null; apiKey: string | null; language: string }

/** Transcreve o arquivo. Gravações WAV longas são divididas em partes e as transcrições, juntadas. */
export async function transcribeAudio(cfg: TranscribeConfig, file: Buffer, mimeType: string, fileName: string): Promise<{ text: string; seconds: number | null }> {
  const wav = parseWav(file);
  const parts = wav && file.length > MAX_UPLOAD ? splitWav(file, wav, MAX_UPLOAD) : [file];
  if (!wav && file.length > MAX_UPLOAD) throw new AiError('invalid_output', 'Áudio maior que 24 MB');
  const texts: string[] = [];
  for (const [i, part] of parts.entries()) {
    texts.push(await upload(cfg, part, mimeType, parts.length > 1 ? fileName.replace(/(\.\w+)?$/, `-${i + 1}$1`) : fileName));
  }
  return { text: texts.map((t) => t.trim()).filter(Boolean).join('\n'), seconds: wav ? Math.round(wav.dataBytes / wav.byteRate) : null };
}

async function upload(cfg: TranscribeConfig, file: Buffer, mimeType: string, fileName: string): Promise<string> {
  const base = (TRANSCRIPTION_PROVIDERS[cfg.provider].baseUrl ?? cfg.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) throw new AiError('not_configured', 'Informe o endereço do servidor de transcrição');
  const boundary = `----omnidesk${randomBytes(12).toString('hex')}`;
  const field = (name: string, value: string) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const safeName = fileName.replace(/["\r\n\\]/g, '_');
  const body = Buffer.concat([
    field('model', cfg.model),
    field('response_format', 'json'),
    ...(cfg.language ? [field('language', cfg.language)] : []),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mimeType}\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const headers: Record<string, string> = { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Accept: 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  let res;
  try {
    res = await safeFetch(`${base}/audio/transcriptions`, {
      method: 'POST', headers, body, timeoutMs: Number(process.env.AI_TIMEOUT_MS) > 0 ? Math.min(Number(process.env.AI_TIMEOUT_MS), 600_000) : 180_000,
      maxBytes: 2_000_000, allowEnv: 'AI_ALLOWED_PRIVATE_HOSTS',
    });
  } catch (err) {
    throw new AiError('provider_error', `Falha ao chamar o serviço de transcrição: ${(err as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new AiError('provider_error', 'Chave recusada pelo serviço de transcrição');
  if (res.status === 404) throw new AiError('provider_error', `Modelo ou endereço de transcrição não encontrado (${cfg.model})`);
  if (res.status === 413) throw new AiError('provider_error', 'Áudio grande demais para o serviço de transcrição');
  if (res.status === 429) throw new AiError('provider_error', 'Limite de uso do serviço de transcrição atingido, tente em instantes');
  if (!res.ok) throw new AiError('provider_error', `Erro do serviço de transcrição (HTTP ${res.status})`);
  const text = typeof res.body === 'string' ? res.body : (res.body as { text?: unknown })?.text;
  if (typeof text !== 'string') throw new AiError('invalid_output', 'O serviço de transcrição devolveu uma resposta fora do formato');
  return text;
}

// ---------- WAV (gravações das ligações) ----------

interface WavInfo { headerEnd: number; dataStart: number; dataBytes: number; byteRate: number; blockAlign: number; fmt: Buffer }

/** Lê o cabeçalho de um WAV PCM. null = não é WAV. */
export function parseWav(b: Buffer): WavInfo | null {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt: Buffer | null = null;
  while (pos + 8 <= b.length) {
    const id = b.toString('latin1', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    if (id === 'fmt ') fmt = b.subarray(pos + 8, pos + 8 + size);
    if (id === 'data') {
      if (!fmt || fmt.length < 16) return null;
      const byteRate = fmt.readUInt32LE(8);
      const blockAlign = fmt.readUInt16LE(12);
      if (!byteRate || !blockAlign) return null;
      const dataStart = pos + 8;
      return { headerEnd: dataStart, dataStart, dataBytes: Math.min(size, b.length - dataStart), byteRate, blockAlign, fmt };
    }
    pos += 8 + size + (size % 2);
  }
  return null;
}

/** Divide o WAV em partes menores que `max`, cada uma com cabeçalho próprio (cortes alinhados às amostras). */
export function splitWav(b: Buffer, w: WavInfo, max: number): Buffer[] {
  const per = Math.floor((max - 64) / w.blockAlign) * w.blockAlign;
  const out: Buffer[] = [];
  for (let off = 0; off < w.dataBytes; off += per) {
    const data = b.subarray(w.dataStart + off, w.dataStart + Math.min(off + per, w.dataBytes));
    out.push(wavFile(w.fmt, data));
  }
  return out;
}

function wavFile(fmt: Buffer, data: Buffer): Buffer {
  const head = Buffer.alloc(12 + 8 + fmt.length + 8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(head.length - 8 + data.length, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(fmt.length, 16);
  fmt.copy(head, 20);
  head.write('data', 20 + fmt.length, 'latin1');
  head.writeUInt32LE(data.length, 24 + fmt.length);
  return Buffer.concat([head, data]);
}
