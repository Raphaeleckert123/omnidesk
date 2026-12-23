import { BadRequestException, Injectable } from '@nestjs/common';
import { isSealedFile, openFile, sealFile } from '../common/crypto.js';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { EntityManager, In, Repository } from 'typeorm';
import { config } from '../config.js';
import { Media } from '../entities/index.js';
import type { MessageType } from '../entities/message.entity.js';
import { S3Client } from './s3.js';
import { inspectUpload, safeFileName } from './upload-safety.js';

export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

/** Tipos aceitos. HTML, SVG e executáveis ficam de fora (risco de código malicioso). */
const ALLOWED: Record<string, MessageType> = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'audio/ogg': 'audio', 'audio/mpeg': 'audio', 'audio/mp4': 'audio', 'audio/aac': 'audio', 'audio/amr': 'audio', 'audio/webm': 'audio', 'audio/wav': 'audio', 'audio/x-wav': 'audio',
  'video/mp4': 'video', 'video/3gpp': 'video',
  'application/pdf': 'document', 'text/plain': 'document', 'text/csv': 'document',
  'application/msword': 'document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'application/zip': 'document',
};

export interface MediaView {
  id: string; fileName: string; mimeType: string; size: number; url: string;
  /** Só em áudios: transcrição (painel). */
  transcript?: { status: 'pending' | 'done' | 'failed'; text: string | null; error: string | null } | null;
}

@Injectable()
export class MediaService {
  private readonly root = resolve(process.env.MEDIA_DIR ?? join(process.cwd(), 'storage'));
  private readonly signKey = createHmac('sha256', config.encryptionKey).update('media-url-signing').digest();

  private readonly s3 = config.mediaS3 ? new S3Client(config.mediaS3) : null;

  constructor(@InjectRepository(Media) private readonly repo: Repository<Media>) {}

  /** Onde fica o arquivo: chave com "s3:" na frente = armazenamento externo; senão, disco local (MEDIA_DIR). */
  private external(kind?: 'recording') {
    return !!this.s3 && (config.mediaS3!.scope === 'all' || kind === 'recording');
  }

  typeOf(mimeType: string): MessageType | null {
    return ALLOWED[mimeType.split(';')[0]!.trim().toLowerCase()] ?? null;
  }

  /** Valida e grava o arquivo. Retorna o registro e o tipo de mensagem correspondente. */
  async save(
    input: { tenantId: string; conversationId: string; buffer: Buffer; mimeType: string; fileName?: string },
    em?: EntityManager,
    maxBytes = MAX_MEDIA_BYTES,
    kind?: 'recording',
  ): Promise<{ media: Media; type: MessageType }> {
    const mimeType = input.mimeType.split(';')[0]!.trim().toLowerCase();
    const type = this.typeOf(mimeType);
    if (!type) throw new BadRequestException(`Tipo de arquivo não permitido: ${mimeType}`);
    if (input.buffer.length === 0 || input.buffer.length > maxBytes) throw new BadRequestException(`Arquivo vazio ou maior que ${Math.round(maxBytes / 1048576)} MB`);
    // Confere o conteúdo de verdade, limita imagem/zip "bomba" e tira GPS e metadados das fotos.
    const buffer = inspectUpload(mimeType, input.buffer);

    const now = new Date();
    let key = `${input.tenantId}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}`;
    // Anexo cifrado (AES-256-GCM) antes de ir para o disco ou para o armazenamento externo: só a API, com a chave, abre.
    if (this.external(kind)) {
      await this.s3!.put(key, sealFile(buffer));
      key = `s3:${key}`;
    } else {
      const path = join(this.root, key);
      await mkdir(dirname(path), { recursive: true });
      // Só aparece com o nome definitivo quando está inteiro: o backup nunca copia um anexo pela metade.
      await writeFile(`${path}.tmp`, sealFile(buffer), { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    }

    const manager = em ?? this.repo.manager;
    const media = await manager.save(Media, manager.create(Media, {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      fileName: safeFileName(input.fileName, mimeType),
      mimeType,
      size: buffer.length,
      storageKey: key,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    }));
    return { media, type };
  }

  /** Caminho no disco de um anexo, para a cópia na nuvem. null = não está neste disco, ou é antigo e está sem cifra. */
  async sealedPath(storageKey: string): Promise<string | null> {
    const path = resolve(this.root, storageKey);
    if (storageKey.startsWith('s3:') || !path.startsWith(this.root + sep)) return null;
    const f = await open(path).catch(() => null);
    if (!f) return null;
    try {
      const head = Buffer.alloc(8);
      await f.read(head, 0, 8, 0);
      return isSealedFile(head) ? path : null;
    } finally {
      await f.close();
    }
  }

  async describe(ids: (string | null | undefined)[], absolute = false): Promise<Map<string, MediaView>> {
    const list = ids.filter((x): x is string => !!x);
    if (!list.length) return new Map();
    const rows = await this.repo.findBy({ id: In(list) });
    return new Map(rows.map((m) => [m.id, this.view(m, absolute)]));
  }

  view(m: Media, absolute = false): MediaView {
    return {
      id: m.id, fileName: m.fileName, mimeType: m.mimeType, size: m.size, url: this.signedUrl(m.id, absolute),
      ...(m.transcriptStatus ? { transcript: { status: m.transcriptStatus, text: m.transcript, error: m.transcriptError } } : {}),
    };
  }

  /** Link temporário (válido por algumas horas). Arredondado para a hora, para o navegador poder usar o cache. */
  signedUrl(id: string, absolute = false) {
    const exp = Math.ceil(Date.now() / 3_600_000) * 3600 + 6 * 3600;
    const path = `/api/media/${id}?exp=${exp}&sig=${this.sign(id, exp)}`;
    return absolute ? `${config.publicApiUrl}${path}` : path;
  }

  verify(id: string, exp: string, sig: string): boolean {
    const e = Number(exp);
    if (!Number.isInteger(e) || e * 1000 < Date.now() || typeof sig !== 'string') return false;
    const expected = Buffer.from(this.sign(id, e));
    const got = Buffer.from(sig);
    return expected.length === got.length && timingSafeEqual(expected, got);
  }

  async open(id: string) {
    const m = await this.repo.findOneBy({ id });
    if (!m) return null;
    return { media: m, file: await this.read(m) };
  }

  async read(m: Media): Promise<Buffer> {
    if (m.storageKey.startsWith('s3:')) {
      if (!this.s3) throw new Error('Arquivo no armazenamento externo, mas MEDIA_S3_* não está configurado');
      return openFile(await this.s3.get(m.storageKey.slice(3)));
    }
    const chunks: Buffer[] = [];
    for await (const c of createReadStream(join(this.root, m.storageKey))) chunks.push(c as Buffer);
    return openFile(Buffer.concat(chunks));
  }

  find(id: string) {
    return this.repo.findOneBy({ id });
  }

  /** Apaga o arquivo (disco ou armazenamento externo) e o registro. */
  async remove(m: Media) {
    if (m.storageKey.startsWith('s3:')) {
      if (!this.s3) throw new Error('MEDIA_S3_* não está configurado');
      await this.s3.delete(m.storageKey.slice(3));
    } else {
      const path = resolve(this.root, m.storageKey);
      if (!path.startsWith(this.root + '/')) throw new Error('caminho inválido');
      await unlink(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    }
    await this.repo.delete({ id: m.id });
  }

  private sign(id: string, exp: number) {
    return createHmac('sha256', this.signKey).update(`${id}.${exp}`).digest('base64url');
  }
}
