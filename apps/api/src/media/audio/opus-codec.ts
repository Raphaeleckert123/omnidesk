import OpusScript from 'opusscript';
import { demuxOpus, muxOpus, packetSeconds, PRE_SKIP } from './ogg-opus.js';
import { parseWav, wavFile } from './wav-file.js';

/** Voz de telefone (8 kHz) fica igual ao original para o ouvido a partir de ~12 kbit/s; 16 deixa folga. */
const BITRATE = 16_000;
const FRAME_MS = 60;
/** Esforço do codificador (0 a 10). Medido com voz de telefone: acima de 3 o som não melhora e o processador gasta o dobro. */
const EFFORT = 3;
const RATES = [8000, 12_000, 16_000, 24_000, 48_000];
type Rate = 8000 | 12000 | 16000 | 24000 | 48000;
const CTL = { bitrate: 4002, vbr: 4006, complexity: 4010, signal: 4024 } as const;
const SIGNAL_VOICE = 3001;
/** Maior áudio que abrimos de volta em WAV (a transcrição de um áudio maior vai compactada mesmo). */
const MAX_OPEN_SECONDS = 90 * 60;

/** Comprime um WAV PCM mono de 16 bits. Lança erro se o formato for outro ou se o resultado não conferir. */
export function wavToOpus(wav: Buffer): Buffer {
  const info = parseWav(wav);
  if (!info) throw new Error('não é WAV');
  const rate = info.fmt.readUInt32LE(4);
  if (info.fmt.readUInt16LE(0) !== 1 || info.fmt.readUInt16LE(2) !== 1 || info.fmt.readUInt16LE(14) !== 16 || !RATES.includes(rate)) throw new Error('formato de WAV não previsto');
  const pcm = wav.subarray(info.dataStart, info.dataStart + info.dataBytes - (info.dataBytes % 2));
  const samples = pcm.length / 2;
  if (!samples) throw new Error('sem som');
  const frame = (rate * FRAME_MS) / 1000, bytes = frame * 2;
  // O codificador atrasa o som em PRE_SKIP: os últimos pacotes têm de cobrir esse atraso também.
  const count = Math.ceil((samples + (PRE_SKIP * rate) / 48_000) / frame);
  const enc = new OpusScript(rate as Rate, 1, OpusScript.Application.VOIP);
  let file: Buffer;
  try {
    enc.encoderCTL(CTL.bitrate, BITRATE);
    enc.encoderCTL(CTL.vbr, 1);
    enc.encoderCTL(CTL.complexity, EFFORT);
    enc.encoderCTL(CTL.signal, SIGNAL_VOICE);
    const packets: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      let part = pcm.subarray(i * bytes, (i + 1) * bytes);
      if (part.length < bytes) part = Buffer.concat([part, Buffer.alloc(bytes - part.length)]);
      packets.push(enc.encode(part, frame));
    }
    file = muxOpus(packets, rate, frame, samples);
  } finally {
    enc.delete();
  }
  verify(file, pcm, rate);
  return file;
}

/** Volume (RMS) de cada segundo. */
function loudness(pcm: Buffer, rate: number): number[] {
  const out: number[] = [], total = Math.floor(pcm.length / 2);
  for (let s = 0; s < total; s += rate) {
    let sum = 0;
    const end = Math.min(total, s + rate);
    for (let i = s; i < end; i++) { const v = pcm.readInt16LE(i * 2); sum += v * v; }
    out.push(Math.sqrt(sum / (end - s)));
  }
  return out;
}

/** O original sai do Asterisk depois disto: abre o arquivo pronto e confere se o som está lá, segundo a segundo. */
function verify(file: Buffer, pcm: Buffer, rate: number) {
  const back = decode(file, rate, Infinity);
  if (!back || back.length < pcm.length) throw new Error('duração não confere');
  const a = loudness(pcm, rate), b = loudness(back.subarray(0, pcm.length), rate);
  for (let i = 0; i < a.length; i++) if (a[i]! > 150 && (b[i]! < a[i]! / 4 || b[i]! > a[i]! * 4)) throw new Error(`som diferente no segundo ${i}`);
}

/** PCM mono de 16 bits na taxa pedida, já sem o atraso do codificador. null = não é Opus ou é longo demais. */
function decode(file: Buffer, rate: number, maxSeconds: number): Buffer | null {
  const f = demuxOpus(file);
  if (!f?.packets.length) return null;
  if (f.packets.reduce((t, p) => t + packetSeconds(p), 0) > maxSeconds) return null;
  const dec = new OpusScript(rate as Rate, 1, OpusScript.Application.VOIP);
  try {
    const out = Buffer.concat(f.packets.filter((p) => p.length).map((p) => dec.decode(p)));
    return out.subarray(Math.round((f.preSkip * rate) / 48_000) * 2);
  } finally {
    dec.delete();
  }
}

/** Abre um .ogg com Opus em WAV de 16 kHz (o que os modelos de transcrição usam). null = não dá para abrir. */
export function opusToWav(file: Buffer): Buffer | null {
  const rate = 16_000, pcm = decode(file, rate, MAX_OPEN_SECONDS);
  if (!pcm?.length) return null;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(rate, 4); fmt.writeUInt32LE(rate * 2, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  return wavFile(fmt, pcm);
}
