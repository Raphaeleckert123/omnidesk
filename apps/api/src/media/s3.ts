import { createHash, createHmac } from 'node:crypto';

/**
 * Cliente mínimo de armazenamento compatível com S3 (AWS S3, MinIO, Wasabi, Backblaze B2, Cloudflare R2,
 * SeaweedFS...). Só o que o OmniDesk usa: gravar, ler e apagar um objeto, com assinatura AWS v4.
 * Os arquivos já chegam cifrados (AES-256-GCM) pela API: o provedor guarda só dados ilegíveis.
 */
export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** true = https://servidor/bucket/chave (MinIO e a maioria); false = https://bucket.servidor/chave (AWS). */
  pathStyle: boolean;
  prefix: string;
}

const sha256 = (d: Buffer | string) => createHash('sha256').update(d).digest('hex');
const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest();
/** Codificação de caminho do S3 (RFC 3986, mantendo "/"). */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%2F/g, '/');

export class S3Error extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export class S3Client {
  constructor(private readonly c: S3Config) {}

  private url(key: string) {
    const base = new URL(this.c.endpoint);
    const path = `${this.c.prefix}${key}`;
    if (this.c.pathStyle) return new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}/${enc(this.c.bucket)}/${enc(path)}`);
    return new URL(`${base.protocol}//${this.c.bucket}.${base.host}${base.pathname.replace(/\/$/, '')}/${enc(path)}`);
  }

  async request(method: 'PUT' | 'GET' | 'DELETE' | 'HEAD', key: string, body?: Buffer): Promise<Buffer> {
    const url = this.url(key);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amzDate.slice(0, 8);
    const payloadHash = sha256(body ?? '');
    const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (body) headers['content-type'] = 'application/octet-stream';
    const signed = Object.keys(headers).sort();
    const canonical = [
      method, url.pathname, '', ...signed.map((h) => `${h}:${headers[h]}`), '', signed.join(';'), payloadHash,
    ].join('\n');
    const scope = `${day}/${this.c.region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
    const key4 = hmac(hmac(hmac(hmac(`AWS4${this.c.secretKey}`, day), this.c.region), 's3'), 'aws4_request');
    const signature = createHmac('sha256', key4).update(toSign).digest('hex');
    const { host: _host, ...send } = headers;
    const res = await fetch(url, {
      method, body: body ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(60_000),
      headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${this.c.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      const code = /<Code>([^<]{1,80})<\/Code>/.exec(buf.toString('utf8'))?.[1] ?? '';
      throw new S3Error(res.status, `armazenamento externo respondeu ${res.status}${code ? ` (${code})` : ''}`);
    }
    return buf;
  }

  put(key: string, body: Buffer) {
    return this.request('PUT', key, body);
  }

  get(key: string) {
    return this.request('GET', key);
  }

  delete(key: string) {
    return this.request('DELETE', key);
  }
}
