import { BadRequestException } from '@nestjs/common';

/**
 * Defesas de upload (checklist de segurança de arquivos enviados), sem biblioteca externa e sem descompactar nada:
 * - tipo real pelo conteúdo (assinatura binária), não só pelo que o cliente diz;
 * - tamanho em pixels da imagem (bomba de pixels) e conteúdo declarado de zip/Office (bomba de descompressão e zip slip);
 * - remoção de metadados das fotos (GPS, modelo do aparelho, miniatura), mantendo só a orientação;
 * - extensão do nome sempre coerente com o tipo.
 */

export const MAX_IMAGE_SIDE = 16_000;
export const MAX_IMAGE_PIXELS = 100_000_000;
export const MAX_ZIP_ENTRIES = 5_000;
export const MAX_ZIP_UNCOMPRESSED = 300 * 1024 * 1024;

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString('latin1');
const bad = (msg: string) => new BadRequestException(msg);

// ---------------------------------------------------------------------------------------------
// Tipo real pelo conteúdo
// ---------------------------------------------------------------------------------------------

const ZIP = (b: Buffer) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05) && (b[3] === 0x04 || b[3] === 0x06);
const OLE = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
const FTYP = (b: Buffer) => ascii(b, 4, 8) === 'ftyp';
const WAV = (b: Buffer) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE';
/** Texto puro não tem byte nulo (binário disfarçado de .txt/.csv tem). */
const TEXT = (b: Buffer) => !b.subarray(0, 8192).includes(0);

export const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/gif': (b) => ascii(b, 0, 4) === 'GIF8',
  'image/webp': (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP',
  'application/pdf': (b) => ascii(b, 0, 5) === '%PDF-',
  'audio/wav': WAV, 'audio/x-wav': WAV,
  'audio/ogg': (b) => ascii(b, 0, 4) === 'OggS',
  'audio/mpeg': (b) => ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0),
  'audio/aac': (b) => ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0),
  'audio/amr': (b) => ascii(b, 0, 5) === '#!AMR',
  'audio/webm': (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
  'audio/mp4': FTYP, 'video/mp4': FTYP, 'video/3gpp': FTYP,
  'application/zip': ZIP,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ZIP,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ZIP,
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ZIP,
  'application/msword': OLE, 'application/vnd.ms-excel': OLE, 'application/vnd.ms-powerpoint': OLE,
  'text/plain': TEXT, 'text/csv': TEXT,
};

// ---------------------------------------------------------------------------------------------
// Dimensões da imagem (lidas do cabeçalho, sem decodificar a imagem)
// ---------------------------------------------------------------------------------------------

function jpegSize(b: Buffer): { w: number; h: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    if (m === 0xda) return null;
    i += 2 + len;
  }
  return null;
}

function webpSize(b: Buffer): { w: number; h: number } | null {
  const kind = ascii(b, 12, 16);
  if (kind === 'VP8X' && b.length >= 30) return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  if (kind === 'VP8 ' && b.length >= 30) return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L' && b.length >= 25) { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
  return null;
}

export function imageSize(mime: string, b: Buffer): { w: number; h: number } | null {
  try {
    if (mime === 'image/png') return b.length >= 24 ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null;
    if (mime === 'image/gif') return b.length >= 10 ? { w: b.readUInt16LE(6), h: b.readUInt16LE(8) } : null;
    if (mime === 'image/jpeg') return jpegSize(b);
    if (mime === 'image/webp') return webpSize(b);
  } catch { /* cabeçalho truncado */ }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Zip e Office: confere o que o arquivo diz conter, sem descompactar
// ---------------------------------------------------------------------------------------------

/** Dentro de um zip/Office: programas e scripts que rodam ao abrir (ou arquivos compactados dentro de compactados, a base das "bombas" em camadas). */
const ZIP_EXECUTABLE = /\.(exe|dll|com|scr|bat|cmd|msi|msp|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|jar|lnk|pif|cpl|reg|sh|apk|appimage|iso|img|dmg|chm|inf|gadget)$/i;
const ZIP_NESTED = /\.(zip|rar|7z|gz|tgz|bz2|xz|tar|cab|z|lz|lzma|zst|arj|ace)$/i;

export function checkZip(b: Buffer, officeMacros = false): void {
  const from = Math.max(0, b.length - 65_557);
  let eocd = -1;
  for (let i = b.length - 22; i >= from; i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad('Arquivo compactado inválido ou corrompido');
  const entries = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12);
  let off = b.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || off === 0xffffffff) throw bad('Arquivo compactado grande demais (zip64 não é aceito)');
  if (entries > MAX_ZIP_ENTRIES) throw bad(`Arquivo compactado com arquivos demais (máximo ${MAX_ZIP_ENTRIES})`);
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (off + 46 > b.length || b.readUInt32LE(off) !== 0x02014b50) throw bad('Arquivo compactado inválido ou corrompido');
    const packed = b.readUInt32LE(off + 20);
    const size = b.readUInt32LE(off + 24);
    const nameLen = b.readUInt16LE(off + 28);
    const name = b.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    if (/(^|[\\/])\.\.([\\/]|$)/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name)) throw bad('Arquivo compactado com caminho suspeito');
    if (b.readUInt16LE(off + 8) & 1) throw bad('Arquivo compactado protegido por senha não é aceito (não dá para conferir o conteúdo)');
    if (ZIP_EXECUTABLE.test(name)) throw bad('Arquivo compactado contém um programa ou script executável');
    if (ZIP_NESTED.test(name)) throw bad('Arquivo compactado dentro de outro compactado não é aceito');
    if (officeMacros && /(^|\/)vbaProject\.bin$/i.test(name)) throw bad('Documento com macros não é aceito');
    if (size > 1024 * 1024 + packed * 100) throw bad('Arquivo compactado com taxa de compressão suspeita (possível bomba de descompressão)');
    total += size;
    if (total > MAX_ZIP_UNCOMPRESSED) throw bad(`Arquivo compactado ocuparia mais de ${MAX_ZIP_UNCOMPRESSED / 1048576} MB depois de aberto`);
    off += 46 + nameLen + b.readUInt16LE(off + 30) + b.readUInt16LE(off + 32);
  }
}

// ---------------------------------------------------------------------------------------------
// PDF e CSV: o que executa ou dispara ao abrir
// ---------------------------------------------------------------------------------------------

/** PDF com JavaScript, ação de abrir programa, arquivo embutido ou conteúdo ativo é recusado (a leitura normal não usa nada disso). */
export function checkPdf(b: Buffer): void {
  const t = b.toString('latin1');
  if (/\/(JavaScript|JS|Launch|EmbeddedFile|EmbeddedFiles|RichMedia|XFA|SubmitForm|ImportData)\b/.test(t)) throw bad('PDF com conteúdo ativo (JavaScript, programa ou arquivo embutido) não é aceito');
  if ((t.match(/\/Type\s*\/Page\b/g)?.length ?? 0) > 5_000) throw bad('PDF com páginas demais');
}

/** Planilha CSV com fórmula que roda comando ou envia dados para fora quando aberta no Excel/Planilhas. */
export function checkCsv(b: Buffer): void {
  const t = b.toString('utf8');
  if (/(^|[,;\t"'\r\n])\s*[=+\-@]\s*(cmd|powershell|pwsh|mshta|msexcel|dde|rundll32|regsvr32|wscript|cscript|hyperlink|importxml|importdata|importhtml|importfeed|importrange|webservice|image)\b/i.test(t)) throw bad('Planilha com fórmula perigosa (executa comando ou envia dados para fora)');
}

// ---------------------------------------------------------------------------------------------
// Metadados das fotos (GPS, aparelho, miniatura): saem; a orientação fica para a foto não girar
// ---------------------------------------------------------------------------------------------

/** Lê só a orientação (1 a 8) do EXIF. */
function exifOrientation(seg: Buffer): number | null {
  try {
    const t = seg.subarray(6); // depois de "Exif\0\0"
    const le = ascii(t, 0, 2) === 'II';
    const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < Math.min(n, 64); i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 2 && v <= 8 ? v : null; }
    }
  } catch { /* EXIF mal formado: descarta */ }
  return null;
}

const orientationSegment = (o: number) => Buffer.concat([
  Buffer.from([0xff, 0xe1, 0x00, 0x22]), Buffer.from('Exif\0\0', 'latin1'),
  Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
]);

export function stripJpegMetadata(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let removed = false;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) throw bad('Imagem JPEG inválida');
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; }
    if (m === 0xd9 || m === 0xda) { out.push(b.subarray(i)); break; } // a partir daqui só vêm os dados da imagem
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) throw bad('Imagem JPEG inválida');
    const seg = b.subarray(i, i + 2 + len);
    if (m === 0xe1 && ascii(seg, 4, 10) === 'Exif\0\0') orientation ??= exifOrientation(seg.subarray(4));
    // APP1 (EXIF/XMP), APP13 (IPTC) e comentários saem; o resto (JFIF, perfil de cor, quantização...) fica
    if (m !== 0xe1 && m !== 0xed && m !== 0xfe) out.push(seg); else removed = true;
    i += 2 + len;
  }
  if (!removed) return b; // nada a tirar: o arquivo segue idêntico
  if (orientation) out.splice(1, 0, orientationSegment(orientation));
  return Buffer.concat(out);
}

const PNG_DROP = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);
export function stripPngMetadata(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 8)];
  let i = 8;
  let dropped = false;
  while (i + 12 <= b.length) {
    const len = b.readUInt32BE(i);
    const end = i + 12 + len;
    if (end > b.length) break; // cabeçalho de chunk estranho: o resto segue como está
    if (PNG_DROP.has(ascii(b, i + 4, i + 8))) dropped = true; else out.push(b.subarray(i, end));
    i = end;
  }
  if (!dropped) return b; // nada a tirar: o arquivo segue idêntico
  if (i < b.length) out.push(b.subarray(i));
  return Buffer.concat(out);
}

// ---------------------------------------------------------------------------------------------
// Ponto de entrada
// ---------------------------------------------------------------------------------------------

/** Valida o conteúdo e devolve o arquivo já higienizado (pode ser menor que o original). */
export function inspectUpload(mime: string, buffer: Buffer): Buffer {
  const magic = MAGIC[mime];
  if (magic && !magic(buffer)) throw bad('O conteúdo do arquivo não corresponde ao tipo informado');
  if (mime.startsWith('image/')) {
    const s = imageSize(mime, buffer);
    if (!s || s.w < 1 || s.h < 1) throw bad('Imagem inválida ou corrompida');
    if (s.w > MAX_IMAGE_SIDE || s.h > MAX_IMAGE_SIDE || s.w * s.h > MAX_IMAGE_PIXELS) throw bad(`Imagem grande demais (máximo ${MAX_IMAGE_SIDE}px por lado e ${MAX_IMAGE_PIXELS / 1_000_000} megapixels)`);
    if (mime === 'image/jpeg') return stripJpegMetadata(buffer);
    if (mime === 'image/png') return stripPngMetadata(buffer);
  }
  if (mime === 'application/zip' || mime.includes('openxmlformats')) checkZip(buffer, mime.includes('openxmlformats'));
  if (mime === 'application/pdf') checkPdf(buffer);
  if (mime === 'text/csv') checkCsv(buffer);
  return buffer;
}

// ---------------------------------------------------------------------------------------------
// Nome do arquivo
// ---------------------------------------------------------------------------------------------

export const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'application/pdf': 'pdf', 'audio/wav': 'wav',
};
const EXT_ALIASES: Record<string, string[]> = { jpg: ['jpg', 'jpeg', 'jpe'] };

/** Sem caracteres de caminho ou de controle, sem ponto inicial, e com a extensão certa para o tipo (`fatura.pdf.exe` vira `fatura.pdf.pdf`). */
export function safeFileName(name: string | undefined, mime: string) {
  let cleaned = (name ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/\.{2,}/g, '.').replace(/^\.+/, '').slice(0, 150).trim();
  const ext = EXT[mime];
  if (cleaned && ext) {
    const have = cleaned.includes('.') ? cleaned.split('.').pop()!.toLowerCase() : '';
    if (!(EXT_ALIASES[ext] ?? [ext]).includes(have)) cleaned = `${cleaned}.${ext}`;
  }
  return cleaned || `arquivo.${ext ?? 'bin'}`;
}
