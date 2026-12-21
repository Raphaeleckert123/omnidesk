import { BadRequestException } from '@nestjs/common';

/**
 * Converte um WAV gravado em estúdio, no computador ou no celular (locutor, dublagem, aviso da equipe) para o
 * formato que o Asterisk toca sem converter na hora da ligação: PCM 16 bits, mono, 8000 Hz.
 * Aceita PCM de 8/16/24/32 bits, ponto flutuante de 32/64 bits, A-law e µ-law, qualquer número de canais e taxa.
 * Feito em JavaScript puro, sem ffmpeg.
 */
export const MAX_PROMPT_BYTES = 30 * 1024 * 1024;
const MAX_SECONDS = 600;
const OUT_RATE = 8000;
/** Passos do filtro por amostra de entrada (precisão da posição entre duas amostras). */
const PHASES = 256;

const HINT = 'Envie um arquivo .wav (qualquer taxa, mono ou estéreo): o sistema converte para o formato de telefone.';
const fail = (why: string): never => {
  throw new BadRequestException(`${why} ${HINT}`);
};

interface Source {
  format: number;
  channels: number;
  rate: number;
  bits: number;
  data: Buffer;
}

function parse(buf: Buffer): Source {
  if (buf.length < 44) fail('Áudio vazio.');
  if (buf.length > MAX_PROMPT_BYTES) fail('Áudio maior que 30 MB.');
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') fail('O arquivo não é um WAV.');
  let off = 12;
  let fmt: Omit<Source, 'data'> | undefined;
  let data: Buffer | undefined;
  while (off + 8 <= buf.length && !(fmt && data)) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (id === 'fmt ' && size >= 16 && start + 16 <= buf.length) {
      let format = buf.readUInt16LE(start);
      // WAVE_FORMAT_EXTENSIBLE: o formato de verdade está no começo do identificador (GUID).
      if (format === 0xfffe && size >= 40 && start + 26 <= buf.length) format = buf.readUInt16LE(start + 24);
      fmt = { format, channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
    } else if (id === 'data') {
      data = buf.subarray(start, Math.min(buf.length, start + size));
    }
    off = start + size + (size % 2);
  }
  if (!fmt) fail('WAV sem cabeçalho de formato.');
  if (!data?.length) fail('WAV sem áudio.');
  return { ...fmt!, data: data! };
}

function alaw(v: number) {
  const a = v ^ 0x55;
  const exp = (a & 0x70) >> 4;
  let s = ((a & 0x0f) << 4) + 8;
  if (exp) s = (s + 0x100) << (exp - 1);
  return (a & 0x80 ? s : -s) / 32768;
}

function ulaw(v: number) {
  const u = ~v & 0xff;
  const s = ((((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4)) - 0x84;
  return (u & 0x80 ? -s : s) / 32768;
}

/** Amostras em ponto flutuante (-1 a 1), com os canais somados em um só. */
function decode({ format, channels, rate, bits, data }: Source): Float32Array {
  if (channels < 1 || channels > 8) fail(`WAV com ${channels} canais.`);
  if (rate < 4000 || rate > 192_000) fail(`Taxa de ${rate} Hz fora do aceito (4 a 192 kHz).`);
  let read: ((off: number) => number) | undefined;
  if (format === 1 && bits === 8) read = (o) => (data.readUInt8(o) - 128) / 128;
  else if (format === 1 && bits === 16) read = (o) => data.readInt16LE(o) / 32768;
  else if (format === 1 && bits === 24) read = (o) => data.readIntLE(o, 3) / 8_388_608;
  else if (format === 1 && bits === 32) read = (o) => data.readInt32LE(o) / 2_147_483_648;
  else if (format === 3 && bits === 32) read = (o) => data.readFloatLE(o);
  else if (format === 3 && bits === 64) read = (o) => data.readDoubleLE(o);
  else if (format === 6 && bits === 8) read = (o) => alaw(data.readUInt8(o));
  else if (format === 7 && bits === 8) read = (o) => ulaw(data.readUInt8(o));
  if (!read) fail(`WAV compactado ou não suportado (formato ${format}, ${bits} bits).`);
  const bytes = bits / 8;
  const frames = Math.floor(data.length / (bytes * channels));
  if (!frames) fail('WAV sem áudio.');
  if (frames / rate > MAX_SECONDS) fail('Áudio com mais de 10 minutos.');
  const out = new Float32Array(frames);
  for (let i = 0, o = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++, o += bytes) sum += read!(o);
    const v = sum / channels;
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

/**
 * Muda a taxa para 8000 Hz com filtro passa-baixa (sinc com janela): sem ele, os agudos da gravação voltariam
 * como chiado. Devolve o controle ao servidor de tempos em tempos para não atrasar as chamadas em andamento.
 */
async function resample(x: Float32Array, rate: number): Promise<Float32Array> {
  if (rate === OUT_RATE) return x;
  const ratio = rate / OUT_RATE;
  const fc = 0.45 * Math.min(1, 1 / ratio);
  const half = Math.ceil(12 / (2 * fc));
  const taps = 2 * half;
  const table = new Float32Array((PHASES + 1) * taps);
  for (let p = 0; p <= PHASES; p++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const t = k - half + 1 - p / PHASES;
      const a = 2 * Math.PI * ((t + half) / taps);
      const s = t === 0 ? 1 : Math.sin(2 * Math.PI * fc * t) / (2 * Math.PI * fc * t);
      const v = s * (0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a));
      table[p * taps + k] = v;
      sum += v;
    }
    for (let k = 0; k < taps; k++) table[p * taps + k]! /= sum;
  }
  const out = new Float32Array(Math.max(1, Math.floor(x.length / ratio)));
  for (let n = 0; n < out.length; n++) {
    if (n % 4000 === 0 && n) await new Promise((r) => setImmediate(r));
    const pos = n * ratio;
    const i = Math.floor(pos);
    const row = Math.round((pos - i) * PHASES) * taps;
    const first = i - half + 1;
    let acc = 0;
    for (let k = Math.max(0, -first), end = Math.min(taps, x.length - first); k < end; k++) acc += table[row + k]! * x[first + k]!;
    out[n] = acc;
  }
  return out;
}

export async function toTelephonyWav(buf: Buffer): Promise<{ wav: Buffer; seconds: number; source: string }> {
  const src = parse(buf);
  const samples = await resample(decode(src), src.rate);
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(OUT_RATE, 24);
  wav.writeUInt32LE(OUT_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]! * 32768))), 44 + i * 2);
  return { wav, seconds: Math.round((samples.length / OUT_RATE) * 10) / 10, source: `${src.rate} Hz, ${src.channels} canal(is), ${src.bits} bits` };
}
