// Armazenamento S3 falso para os testes: guarda objetos em memória e confere a assinatura AWS v4 de cada pedido
// (recalculada aqui, de forma independente da API). GET /_control/objects lista o que está guardado.
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';

const sha = (d) => createHash('sha256').update(d).digest('hex');
const hm = (k, d) => createHmac('sha256', k).update(d).digest();

export function startMockS3({ port = 4030, accessKey, secretKey, region = 'us-east-1' }) {
  const objects = new Map();
  let rejected = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/_control/objects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ rejected, objects: [...objects.entries()].map(([k, v]) => ({ key: k, size: v.length, head: v.subarray(0, 4).toString('latin1') })) }));
    }
    const fail = (status, code) => { rejected++; res.writeHead(status, { 'Content-Type': 'application/xml' }); res.end(`<Error><Code>${code}</Code></Error>`); };
    // Assinatura: Credential=<key>/<dia>/<região>/s3/aws4_request, SignedHeaders=..., Signature=...
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    if (!m || m[1] !== accessKey || m[3] !== region) return fail(403, 'InvalidAccessKeyId');
    if (req.headers['x-amz-content-sha256'] !== sha(body)) return fail(400, 'XAmzContentSHA256Mismatch');
    const signed = m[4].split(';');
    const canonical = [req.method, url.pathname, '', ...signed.map((h) => `${h}:${String(req.headers[h]).trim()}`), '', m[4], req.headers['x-amz-content-sha256']].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], `${m[2]}/${region}/s3/aws4_request`, sha(canonical)].join('\n');
    const k = hm(hm(hm(hm(`AWS4${secretKey}`, m[2]), region), 's3'), 'aws4_request');
    if (createHmac('sha256', k).update(toSign).digest('hex') !== m[5]) return fail(403, 'SignatureDoesNotMatch');
    const key = decodeURIComponent(url.pathname);
    if (req.method === 'PUT') { objects.set(key, body); res.writeHead(200, { ETag: `"${sha(body).slice(0, 32)}"` }); return res.end(); }
    if (req.method === 'GET') {
      const o = objects.get(key);
      if (!o) return fail(404, 'NoSuchKey');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(o);
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    return fail(405, 'MethodNotAllowed');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, objects })));
}

if (process.argv[1]?.endsWith('mock-s3.mjs')) {
  await startMockS3({ port: Number(process.env.MOCK_S3_PORT ?? 4030), accessKey: process.env.MEDIA_S3_ACCESS_KEY, secretKey: process.env.MEDIA_S3_SECRET_KEY });
  console.log('S3 falso em http://127.0.0.1:4030');
}
