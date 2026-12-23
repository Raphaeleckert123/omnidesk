/** Leitura e montagem de WAV PCM (gravações das ligações), sem dependências. */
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

export function wavFile(fmt: Buffer, data: Buffer): Buffer {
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
