// Armazenamento S3 falso para os testes: guarda objetos em memória e confere a assinatura AWS v4 de cada pedido
// (recalculada aqui, de forma independente da API). GET /_control/objects lista o que está guardado.
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';

const sha = (d) => createHash('sha256').update(d).digest('hex');
const hm = (k, d) => createHmac('sha256', k).update(d).digest();

const enc = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function startMockS3({ port = 4030, accessKey, secretKey, region = 'us-east-1' }) {
  const objects = new Map();
  const puts = []; // o que foi gravado, na ordem
  const modified = new Map(); // caminho -> quando (o teste pode envelhecer)
  const flags = { denyList: false };
  const store = (k, v) => { puts.push(k); objects.set(k, v); modified.set(k, Date.now()); };
  const uploads = new Map(); // uploadId -> { key, parts: Map }
  let nextUpload = 1;
  let rejected = 0;
  let multipart = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/_control/objects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ rejected, multipart, pending: uploads.size, objects: [...objects.entries()].map(([k, v]) => ({ key: k, size: v.length, head: v.subarray(0, 4).toString('latin1') })) }));
    }
    const fail = (status, code) => { rejected++; res.writeHead(status, { 'Content-Type': 'application/xml' }); res.end(`<Error><Code>${code}</Code></Error>`); };
    // Assinatura: Credential=<key>/<dia>/<região>/s3/aws4_request, SignedHeaders=..., Signature=...
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    if (!m || m[1] !== accessKey || m[3] !== region) return fail(403, 'InvalidAccessKeyId');
    if (req.headers['x-amz-content-sha256'] !== sha(body)) return fail(400, 'XAmzContentSHA256Mismatch');
    const signed = m[4].split(';');
    const query = [...url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');
    const canonical = [req.method, url.pathname, query, ...signed.map((h) => `${h}:${String(req.headers[h]).trim()}`), '', m[4], req.headers['x-amz-content-sha256']].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], `${m[2]}/${region}/s3/aws4_request`, sha(canonical)].join('\n');
    const k = hm(hm(hm(hm(`AWS4${secretKey}`, m[2]), region), 's3'), 'aws4_request');
    if (createHmac('sha256', k).update(toSign).digest('hex') !== m[5]) return fail(403, 'SignatureDoesNotMatch');
    const key = decodeURIComponent(url.pathname);
    const q = url.searchParams;
    if (req.method === 'POST' && q.has('uploads')) {
      const id = `up${nextUpload++}`; uploads.set(id, { key, parts: new Map() });
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (q.has('uploadId')) {
      const up = uploads.get(q.get('uploadId'));
      if (!up) return fail(404, 'NoSuchUpload');
      if (req.method === 'PUT' && q.has('partNumber')) { up.parts.set(Number(q.get('partNumber')), body); res.writeHead(200, { ETag: `"${sha(body).slice(0, 32)}"` }); return res.end(); }
      if (req.method === 'POST') {
        const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        if (!nums.length || nums.some((n, i) => i && n <= nums[i - 1]) || nums.some((n) => !up.parts.has(n))) return fail(400, 'InvalidPart');
        store(up.key, Buffer.concat(nums.map((n) => up.parts.get(n)))); uploads.delete(q.get('uploadId')); multipart++;
        res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end('<CompleteMultipartUploadResult><ETag>"mp"</ETag></CompleteMultipartUploadResult>');
      }
      if (req.method === 'DELETE') { uploads.delete(q.get('uploadId')); res.writeHead(204); return res.end(); }
    }
    if (req.method === 'PUT') { store(key, body); res.writeHead(200, { ETag: `"${sha(body).slice(0, 32)}"` }); return res.end(); }
    if (req.method === 'GET' && q.get('list-type') === '2') {
      if (flags.denyList) return fail(403, 'AccessDenied');
      // Páginas pequenas de propósito, para o cliente ter de seguir a continuação.
      const root = key.endsWith('/') ? key : `${key}/`;
      const all = [...objects.keys()].filter((k) => k.startsWith(root + (q.get('prefix') ?? ''))).sort().filter((k) => !q.has('continuation-token') || k > q.get('continuation-token'));
      const page = all.slice(0, 5), more = all.length > page.length;
      const item = (k) => `<Contents><Key>${k.slice(root.length)}</Key><LastModified>${new Date(modified.get(k)).toISOString()}</LastModified><Size>${objects.get(k).length}</Size></Contents>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ''}${page.map(item).join('')}</ListBucketResult>`);
    }
    if (req.method === 'GET') {
      const o = objects.get(key);
      if (!o) return fail(404, 'NoSuchKey');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(o);
    }
    if (req.method === 'HEAD') {
      const o = objects.get(key);
      res.writeHead(o ? 200 : 404, o ? { 'Content-Length': o.length } : {}); return res.end();
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    return fail(405, 'MethodNotAllowed');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, objects, puts, modified, flags })));
}

if (process.argv[1]?.endsWith('mock-s3.mjs')) {
  await startMockS3({ port: Number(process.env.MOCK_S3_PORT ?? 4030), accessKey: process.env.MEDIA_S3_ACCESS_KEY, secretKey: process.env.MEDIA_S3_SECRET_KEY });
  console.log('S3 falso em http://127.0.0.1:4030');
}
