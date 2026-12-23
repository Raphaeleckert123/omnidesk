/**
 * Arquivo .ogg com áudio Opus: montagem e leitura (RFC 3533 e RFC 7845). O Opus é o codec das mensagens de voz do
 * WhatsApp; numa ligação ele ocupa cerca de um oitavo do WAV e toca direto no navegador.
 * Só o "envelope" é feito aqui. Quem comprime o som é a biblioteca opus (veja opus-worker.ts).
 */
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

function crc(b: Buffer) {
  let c = 0;
  for (let i = 0; i < b.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ b[i]!) & 0xff]!) >>> 0;
  return c;
}

/** O relógio do Opus dentro do Ogg é sempre 48 kHz, qualquer que seja a taxa do som. */
const CLOCK = 48_000;
/** Atraso do codificador, que o tocador pula no começo (6,5 ms). */
export const PRE_SKIP = 312;
/** Pacotes por página: cerca de um segundo, para dar para avançar no áudio com precisão. */
const PACKETS_PER_PAGE = 16;

function page(serial: number, seq: number, granule: number, flags: number, packets: Buffer[]) {
  const lacing: number[] = [];
  for (const p of packets) {
    for (let left = p.length; ; left -= 255) {
      lacing.push(Math.min(left, 255));
      if (left < 255) break;
    }
  }
  const head = Buffer.alloc(27 + lacing.length);
  head.write('OggS', 0, 'latin1');
  head[5] = flags;
  head.writeBigUInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(serial, 14);
  head.writeUInt32LE(seq, 18);
  head[26] = lacing.length;
  Buffer.from(lacing).copy(head, 27);
  const out = Buffer.concat([head, ...packets]);
  out.writeUInt32LE(crc(out), 22);
  return out;
}

/**
 * Monta o arquivo. `samples` é a quantidade de amostras do som original na taxa `rate`: o fim é marcado nela, então a
 * duração fica idêntica à da gravação. `frame` é o tamanho de cada pacote, em amostras da mesma taxa.
 */
export function muxOpus(packets: Buffer[], rate: number, frame: number, samples: number): Buffer {
  const scale = CLOCK / rate, end = PRE_SKIP + samples * scale;
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1; // versão
  head[9] = 1; // mono
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(rate, 12);
  const vendor = Buffer.from('OmniDesk');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'latin1');
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  const serial = 1;
  const out = [page(serial, 0, 0, 2, [head]), page(serial, 1, 0, 0, [tags])];
  for (let i = 0; i < packets.length; i += PACKETS_PER_PAGE) {
    const part = packets.slice(i, i + PACKETS_PER_PAGE), last = i + part.length >= packets.length;
    out.push(page(serial, out.length, last ? end : (i + part.length) * frame * scale, last ? 4 : 0, part));
  }
  return Buffer.concat(out);
}

export interface OpusFile { packets: Buffer[]; preSkip: number; channels: number }

/** Separa os pacotes de um .ogg com Opus. null = não é, ou está corrompido. */
export function demuxOpus(b: Buffer): OpusFile | null {
  const packets: Buffer[] = [];
  let pending: Buffer[] = [], serial = -1, off = 0;
  while (off + 27 <= b.length && b.toString('latin1', off, off + 4) === 'OggS') {
    const n = b[off + 26]!, table = off + 27;
    if (table + n > b.length) break;
    let pos = table + n;
    const mine = serial < 0 || b.readUInt32LE(off + 14) === serial;
    if (serial < 0) serial = b.readUInt32LE(off + 14);
    let start = pos;
    for (let i = 0; i < n; i++) {
      const len = b[table + i]!;
      pos += len;
      if (len < 255) {
        if (mine) { pending.push(b.subarray(start, Math.min(pos, b.length))); packets.push(pending.length === 1 ? pending[0]! : Buffer.concat(pending)); pending = []; }
        start = pos;
      }
    }
    if (mine && start < pos) pending.push(b.subarray(start, Math.min(pos, b.length)));
    off = pos;
  }
  const head = packets[0];
  if (!head || head.length < 19 || head.toString('latin1', 0, 8) !== 'OpusHead') return null;
  return { packets: packets.slice(2), preSkip: head.readUInt16LE(10), channels: head[9]! };
}

/** Duração de um pacote Opus em segundos, lida do primeiro byte (RFC 6716, seção 3.1). */
export function packetSeconds(p: Buffer): number {
  if (!p.length) return 0;
  const config = p[0]! >> 3, code = p[0]! & 3;
  const ms = config < 12 ? [10, 20, 40, 60][config & 3]! : config < 16 ? [10, 20][config & 1]! : [2.5, 5, 10, 20][config & 3]!;
  const frames = code === 0 ? 1 : code < 3 ? 2 : (p[1] ?? 0) & 63;
  return Math.min(120, ms * frames) / 1000;
}

/**
 * Duração em segundos, somando os pacotes de verdade: o número escrito no arquivo pode vir forjado por quem enviou, e
 * esta conta entra na cota de minutos de transcrição. null = não é Ogg com Opus.
 */
export function opusSeconds(b: Buffer): number | null {
  if (b.length < 47 || b.toString('latin1', 0, 4) !== 'OggS') return null;
  const f = demuxOpus(b);
  if (!f) return null;
  const secs = f.packets.reduce((t, p) => t + packetSeconds(p), 0) - f.preSkip / CLOCK;
  return Math.max(0, Math.min(secs, b.length / 100));
}
