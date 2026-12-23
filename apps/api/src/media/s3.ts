import { createHash, createHmac } from 'node:crypto';
import { open } from 'node:fs/promises';

/**
 * Cliente mínimo de armazenamento compatível com S3 (AWS S3, MinIO, Wasabi, Backblaze B2, Cloudflare R2,
 * SeaweedFS...). Só o que o OmniDesk usa: gravar, ler, listar e apagar objetos, com assinatura AWS v4.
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

export interface S3Object {
  /** Sem o prefixo configurado. */
  key: string;
  size: number;
  modified: number;
}

const unxml = (s: string) => s.replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export class S3Client {
  constructor(private readonly c: S3Config) {}

  /** Endereço do objeto; null = o próprio bucket (listagem). */
  private url(key: string | null) {
    const base = new URL(this.c.endpoint);
    const path = key === null ? '' : `${this.c.prefix}${key}`;
    if (this.c.pathStyle) return new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}/${enc(this.c.bucket)}/${enc(path)}`);
    return new URL(`${base.protocol}//${this.c.bucket}.${base.host}${base.pathname.replace(/\/$/, '')}/${enc(path)}`);
  }

  async request(method: 'PUT' | 'GET' | 'DELETE' | 'HEAD' | 'POST', key: string, body?: Buffer, query: Record<string, string> = {}): Promise<Buffer> {
    return (await this.send(method, key, body, query)).body;
  }

  private async send(method: 'PUT' | 'GET' | 'DELETE' | 'HEAD' | 'POST', key: string | null, body?: Buffer, query: Record<string, string> = {}) {
    const url = this.url(key);
    const qs = Object.keys(query).sort().map((k) => `${enc(k).replace(/\//g, '%2F')}=${enc(query[k]).replace(/\//g, '%2F')}`).join('&');
    if (qs) url.search = qs;
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amzDate.slice(0, 8);
    const payloadHash = sha256(body ?? '');
    const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (body) headers['content-type'] = method === 'POST' ? 'application/xml' : 'application/octet-stream';
    const signed = Object.keys(headers).sort();
    const canonical = [
      method, url.pathname, qs, ...signed.map((h) => `${h}:${headers[h]}`), '', signed.join(';'), payloadHash,
    ].join('\n');
    const scope = `${day}/${this.c.region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
    const key4 = hmac(hmac(hmac(hmac(`AWS4${this.c.secretKey}`, day), this.c.region), 's3'), 'aws4_request');
    const signature = createHmac('sha256', key4).update(toSign).digest('hex');
    const { host: _host, ...send } = headers;
    const res = await fetch(url, {
      method, body: body ? new Uint8Array(body) : undefined, signal: AbortSignal.timeout(body && body.length > 8 << 20 ? 600_000 : 60_000),
      headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${this.c.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      const code = /<Code>([^<]{1,80})<\/Code>/.exec(buf.toString('utf8'))?.[1] ?? '';
      throw new S3Error(res.status, `armazenamento externo respondeu ${res.status}${code ? ` (${code})` : ''}`);
    }
    return { body: buf, etag: res.headers.get('etag') ?? '', length: Number(res.headers.get('content-length')) };
  }

  /**
   * Envia um arquivo do disco. Até `partBytes` vai num pedido só; maior que isso, em partes (multipart), lendo um
   * pedaço por vez: um backup de vários GB não precisa caber na memória.
   */
  async putFile(key: string, path: string, partBytes = 64 << 20): Promise<void> {
    const fh = await open(path, 'r');
    try {
      const { size } = await fh.stat();
      const read = async (pos: number, len: number) => {
        const b = Buffer.alloc(len);
        const { bytesRead } = await fh.read(b, 0, len, pos);
        return b.subarray(0, bytesRead);
      };
      if (size <= partBytes) {
        await this.put(key, await read(0, size));
        return;
      }
      const init = (await this.request('POST', key, undefined, { uploads: '' })).toString('utf8');
      const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init)?.[1];
      if (!uploadId) throw new S3Error(500, 'armazenamento externo não iniciou o envio em partes');
      const parts: string[] = [];
      try {
        for (let pos = 0, n = 1; pos < size; pos += partBytes, n++) {
          const { etag } = await this.send('PUT', key, await read(pos, Math.min(partBytes, size - pos)), { partNumber: String(n), uploadId });
          parts.push(`<Part><PartNumber>${n}</PartNumber><ETag>${etag.replace(/[<>&]/g, '')}</ETag></Part>`);
        }
        const done = await this.request('POST', key, Buffer.from(`<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`), { uploadId });
        // O S3 pode responder 200 com um erro no corpo.
        if (/<Error>/.test(done.toString('utf8'))) throw new S3Error(500, 'armazenamento externo recusou juntar as partes');
      } catch (err) {
        await this.request('DELETE', key, undefined, { uploadId }).catch(() => undefined);
        throw err;
      }
    } finally {
      await fh.close();
    }
  }

  put(key: string, body: Buffer) {
    return this.request('PUT', key, body);
  }

  /** Tamanho do objeto, ou null se não existe (sem permissão de listar, a AWS responde 403 no lugar de 404). */
  async size(key: string): Promise<number | null> {
    try {
      return (await this.send('HEAD', key)).length;
    } catch (err) {
      if (err instanceof S3Error && (err.status === 404 || err.status === 403)) return null;
      throw err;
    }
  }

  /** Todos os objetos que começam com `prefix`. */
  async list(prefix: string): Promise<S3Object[]> {
    const out: S3Object[] = [];
    let token = '';
    do {
      const xml = (await this.send('GET', null, undefined, {
        'list-type': '2', prefix: `${this.c.prefix}${prefix}`, ...(token ? { 'continuation-token': token } : {}),
      })).body.toString('utf8');
      for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const field = (n: string) => new RegExp(`<${n}>([^<]*)</${n}>`).exec(item)?.[1] ?? '';
        const key = unxml(field('Key'));
        if (key.startsWith(this.c.prefix)) out.push({ key: key.slice(this.c.prefix.length), size: Number(field('Size')), modified: Date.parse(field('LastModified')) });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unxml(/<NextContinuationToken>([^<]+)</.exec(xml)?.[1] ?? '') : '';
    } while (token);
    return out;
  }

  get(key: string) {
    return this.request('GET', key);
  }

  delete(key: string) {
    return this.request('DELETE', key);
  }
}
