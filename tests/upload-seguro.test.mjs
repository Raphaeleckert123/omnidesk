// Segurança de upload: tipo real pelo conteúdo, bomba de pixels, bomba de descompressão (zip), zip slip, GPS/EXIF removidos
// (mantendo a orientação), extensão coerente com o tipo. Roda depois do seed; usa a API compilada (dist) para as funções puras.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const API = process.env.API_URL ?? 'http://localhost:3001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (c, l) => { console.log(`${c ? 'OK  ' : 'FALHA'} ${l}`); if (!c) fails++; };
async function http(method, path, body, token) {
  const h = {};
  if (body !== undefined && !(body instanceof FormData)) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(API + path, { method, headers: h, body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
}
const login = async (email) => (await http('POST', '/api/auth/login', { email, password: process.env.SEED_PASSWORD })).data.accessToken;

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const sup = await login('supervisor@teste.invalid');
const admin = await login('admin@teste.invalid');
const KEY = (await http('GET', '/api/channels', undefined, admin)).data.find((c) => c.type === 'webchat').publicKey;
const sess = (await http('POST', `/api/public/webchat/${KEY}/session`, { name: 'Cliente Upload', email: 'upload@example.com' })).data;
await http('POST', '/api/public/webchat/messages', { body: 'Oi' }, sess.token);
await sleep(600);
const convId = (await db.query('SELECT id FROM conversations ORDER BY "createdAt" DESC LIMIT 1')).rows[0].id;

// ---- Arquivos de teste montados byte a byte
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const seg = (m, data) => Buffer.concat([Buffer.from([0xff, m]), u16(data.length + 2), data]);
// EXIF com orientação 6 (girar 90°) e um "GPS" reconhecível
const tiff = Buffer.concat([Buffer.from('MM\0*\0\0\0\x08', 'latin1'), Buffer.from([0, 2]),
  Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]), Buffer.from([0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0x30]), Buffer.alloc(4), Buffer.from('GPS-LAT-30.0277S-LON-51.2287W')]);
const sof = (w, h) => seg(0xc0, Buffer.concat([Buffer.from([8]), u16(h), u16(w), Buffer.from([1, 1, 0x11, 0])]));
const jpeg = (w, h, withExif = true) => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  ...(withExif ? [seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])), seg(0xfe, Buffer.from('comentario-secreto'))] : []),
  sof(w, h), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from('dados-da-imagem'), Buffer.from([0xff, 0xd9])]);
const chunk = (type, data) => Buffer.concat([u32(data.length), Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
const png = (w, h, extra = []) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', Buffer.concat([u32(w), u32(h), Buffer.from([8, 2, 0, 0, 0])])), ...extra, chunk('IDAT', Buffer.from('xx')), chunk('IEND', Buffer.alloc(0))]);
const le32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const le16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const zip = (entries) => {
  const cd = entries.map((e) => Buffer.concat([le32(0x02014b50), le16(20), le16(20), le16(0), le16(8), le32(0), le32(0), le32(e.packed), le32(e.size), le16(e.name.length), le16(0), le16(0), le16(0), le16(0), le32(0), le32(0), Buffer.from(e.name)]));
  const cdBuf = Buffer.concat(cd);
  return Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(26), cdBuf, le32(0x06054b50), le16(0), le16(0), le16(entries.length), le16(entries.length), le32(cdBuf.length), le32(4 + 26), le16(0)]);
};
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

async function upload(buf, type, name) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type }), name);
  fd.append('internal', 'true');
  return http('POST', `/api/conversations/${convId}/attachments`, fd, sup);
}

// ---- Tipo real pelo conteúdo
let r = await upload(Buffer.from('isto é texto, não imagem'), 'image/png', 'foto.png');
check(r.status === 400 && /não corresponde/.test(r.data.message), 'texto disfarçado de PNG é recusado');
r = await upload(Buffer.from('MZ\x90\0 executavel'), 'video/mp4', 'filme.mp4');
check(r.status === 400, 'executável disfarçado de vídeo MP4 é recusado');
r = await upload(Buffer.from('MZ\x90\0 executavel'), 'application/zip', 'a.zip');
check(r.status === 400, 'executável disfarçado de zip é recusado');
r = await upload(Buffer.from('a;b\0\0\0\x01\x02;c'), 'text/csv', 'dados.csv');
check(r.status === 400, 'binário disfarçado de CSV é recusado');
r = await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml', 'x.svg');
check(r.status === 400 && /não permitido/.test(r.data.message), 'SVG nunca é aceito');
r = await upload(Buffer.from('<html><script>alert(1)</script></html>'), 'text/html', 'x.html');
check(r.status === 400, 'HTML nunca é aceito');
r = await upload(Buffer.from('a;b\nc;d\n'), 'text/csv', 'dados.csv');
check(r.status === 201 || r.status === 200, 'CSV de verdade passa');

// ---- Bomba de pixels
r = await upload(png(50_000, 50_000), 'image/png', 'enorme.png');
check(r.status === 400 && /grande demais/.test(r.data.message), 'PNG de 50 000 x 50 000 px é recusado');
r = await upload(jpeg(20_000, 100), 'image/jpeg', 'larga.jpg');
check(r.status === 400 && /grande demais/.test(r.data.message), 'JPEG com 20 000 px de largura é recusado');
r = await upload(png(12_000, 12_000), 'image/png', 'muitos-pixels.png');
check(r.status === 400, 'imagem de 144 megapixels é recusada');
r = await upload(png(1280, 720), 'image/png', 'ok.png');
check(r.status === 201 || r.status === 200, 'imagem normal (1280x720) passa');

// ---- Zip bomb e zip slip
r = await upload(zip([{ name: 'a.txt', packed: 1000, size: 400 * 1024 * 1024 }]), 'application/zip', 'bomba.zip');
check(r.status === 400, 'zip que ocuparia 400 MB aberto é recusado');
r = await upload(zip([{ name: 'a.bin', packed: 100, size: 50 * 1024 * 1024 }]), 'application/zip', 'taxa.zip');
check(r.status === 400 && /compressão suspeita/.test(r.data.message), 'taxa de compressão absurda é recusada');
r = await upload(zip([{ name: '../../etc/cron.d/x', packed: 10, size: 10 }]), 'application/zip', 'slip.zip');
check(r.status === 400 && /caminho suspeito/.test(r.data.message), 'zip com caminho "../" (zip slip) é recusado');
r = await upload(zip([{ name: 'ola.txt', packed: 20, size: 40 }]), 'application/zip', 'bom.zip');
check(r.status === 201 || r.status === 200, 'zip normal passa');
r = await upload(zip([{ name: 'word/document.xml', packed: 500, size: 2000 }]), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'doc.docx');
check(r.status === 201 || r.status === 200, 'documento Word normal passa');
r = await upload(zip([{ name: 'word/x.xml', packed: 10, size: 900 * 1024 * 1024 }]), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'bomba.docx');
check(r.status === 400, 'documento Word "bomba" é recusado');

// ---- GPS e metadados das fotos
const photo = jpeg(640, 480);
check(photo.includes('GPS-LAT') && photo.includes('comentario-secreto'), '(preparo) a foto de teste tem GPS e comentário');
r = await upload(photo, 'image/jpeg', 'minha foto.jpg');
check(r.status === 201 || r.status === 200, 'foto com GPS é aceita');
const url = (r.data.media ?? r.data.attachment ?? {}).url ?? JSON.stringify(r.data).match(/"url":"([^"]+)"/)?.[1];
if (url) {
  const served = Buffer.from(await (await fetch(url.startsWith('http') ? url : API + url)).arrayBuffer());
  check(served.length < photo.length, 'a foto guardada é menor que a original (metadados saíram)');
  check(!served.includes('GPS-LAT') && !served.includes('comentario-secreto'), 'o arquivo entregue não tem GPS nem comentário');
  check(served[0] === 0xff && served[1] === 0xd8 && served.includes('Exif') && served.includes(Buffer.from([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06])), 'mas mantém a orientação, para a foto não girar');
  check(served.includes('dados-da-imagem'), 'e os dados da imagem seguem intactos');
} else check(false, 'url da mídia não encontrada na resposta: ' + JSON.stringify(r.data).slice(0, 200));
const secret = png(10, 10, [chunk('tEXt', Buffer.from('Location\0GPS-PNG-SECRETO')), chunk('eXIf', Buffer.from('GPS-EXIF-PNG'))]);
r = await upload(secret, 'image/png', 'print.png');
const url2 = JSON.stringify(r.data).match(/"url":"([^"]+)"/)?.[1];
const served2 = url2 ? Buffer.from(await (await fetch(url2.startsWith('http') ? url2 : API + url2)).arrayBuffer()) : Buffer.alloc(0);
check(served2.length > 0 && !served2.includes('GPS-PNG-SECRETO') && !served2.includes('GPS-EXIF-PNG') && served2.includes('IHDR') && served2.includes('IEND'), 'PNG: textos e EXIF saem, a imagem fica');

// ---- Nome do arquivo
r = await upload(pdf, 'application/pdf', 'fatura.pdf.exe');
check((r.status === 201 || r.status === 200) && /fatura\.pdf\.exe\.pdf/.test(JSON.stringify(r.data)), 'nome "fatura.pdf.exe" ganha a extensão do tipo real (.pdf)');
r = await upload(pdf, 'application/pdf', '../../etc/passwd');
check((r.status === 201 || r.status === 200) && !/\.\.|\//.test(JSON.parse(JSON.stringify(r.data)).media?.fileName ?? 'x') , 'nome com "../" não vira caminho');
const nameOf = (x) => JSON.stringify(x).match(/"fileName":"([^"]*)"/)?.[1] ?? '';
r = await upload(pdf, 'application/pdf', 'a\\b/../c.pdf');
check(!/[\\/]|\.\./.test(nameOf(r.data)) && nameOf(r.data).endsWith('.pdf'), 'barras e ".." no nome viram "_": ' + nameOf(r.data));

await db.end();
if (fails) { console.error(`\n${fails} verificação(ões) falharam`); process.exit(1); }
console.log('\nTodos os testes de upload seguro passaram');
