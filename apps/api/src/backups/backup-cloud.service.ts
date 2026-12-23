import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { generateX25519Identity, identityToRecipient } from 'age-encryption';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { IsNull, LessThan, Not, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service.js';
import { config } from '../config.js';
import type { AuthUser } from '../common/types.js';
import { BackupRun, BackupSettings } from '../entities/index.js';
import type { BackupDestination } from '../entities/backup-run.entity.js';
import { webhookUrlError } from '../integrations/webhooks.service.js';
import { S3Client } from '../media/s3.js';

const TICK_MS = Math.max(500, Number(process.env.BACKUP_UPLOAD_TICK_MS) || 30_000);
/** Tamanho de cada parte no envio de arquivos grandes (o S3 exige no mínimo 5 MB, menos na última). */
const PART_BYTES = Math.max(1024, Number(process.env.BACKUP_UPLOAD_PART_BYTES) || 64 << 20);
/** Espera antes de cada nova tentativa de envio (ms). */
const RETRY_MS = (process.env.BACKUP_UPLOAD_RETRY_MS ?? '60000,300000,1800000,7200000').split(',').map(Number).filter((n) => n > 0);
/** Pasta das partes de anexos no bucket: ficam fora da pasta de cada backup porque servem a vários. */
const PARTS_FOLDER = 'anexos';
export const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;

/** Provedores com endereço conhecido (o administrador só escolhe e preenche bucket e chaves). */
export const PROVIDERS: Record<string, { label: string; endpoint?: string; region?: string; pathStyle: boolean; hint: string }> = {
  aws: { label: 'Amazon S3', endpoint: 'https://s3.{region}.amazonaws.com', region: 'sa-east-1', pathStyle: false, hint: 'Região do bucket (ex.: sa-east-1 = São Paulo).' },
  b2: { label: 'Backblaze B2', endpoint: 'https://s3.{region}.backblazeb2.com', region: 'us-west-004', pathStyle: true, hint: 'Região mostrada no endpoint do bucket (ex.: us-west-004). Use uma Application Key.' },
  r2: { label: 'Cloudflare R2', endpoint: 'https://{account}.r2.cloudflarestorage.com', region: 'auto', pathStyle: true, hint: 'Troque {account} pelo ID da sua conta Cloudflare. Região: auto.' },
  wasabi: { label: 'Wasabi', endpoint: 'https://s3.{region}.wasabisys.com', region: 'us-east-1', pathStyle: true, hint: 'Região do bucket (ex.: us-east-1).' },
  gcs: { label: 'Google Cloud Storage', endpoint: 'https://storage.googleapis.com', region: 'auto', pathStyle: true, hint: 'Crie uma chave HMAC (Configurações → Interoperabilidade) e use-a como access key e secret.' },
  spaces: { label: 'DigitalOcean Spaces', endpoint: 'https://{region}.digitaloceanspaces.com', region: 'nyc3', pathStyle: false, hint: 'Região do Space (ex.: nyc3).' },
  other: { label: 'Outro compatível com S3 (MinIO, NAS...)', pathStyle: true, hint: 'Informe o endereço completo do servidor.' },
};

export interface SettingsInput {
  ageRecipient?: string | null;
  includeMedia?: boolean;
  includeLogs?: boolean;
  hour?: number;
  keepDays?: number;
  destination?: BackupDestination;
  destinationSecret?: string;
}

/** Configuração dos backups e envio dos arquivos para a nuvem (S3 compatível). */
@Injectable()
export class BackupCloudService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Backup');
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly audit: AuditService,
    @InjectRepository(BackupSettings) private readonly settings: Repository<BackupSettings>,
    @InjectRepository(BackupRun) private readonly runs: Repository<BackupRun>,
  ) {}

  onModuleInit() {
    // Só a instância que enxerga a pasta de backups envia.
    if (config.backupDir) this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async get(): Promise<BackupSettings> {
    return (await this.settings.findOneBy({ id: 1 })) ?? this.settings.create({ id: 1, ageRecipient: null, includeMedia: true, includeLogs: false, hour: 3, keepDays: 14, destination: { type: 'none' }, destinationSecret: null });
  }

  /** Para o painel: nunca devolve o segredo do destino, só se está configurado. */
  async view() {
    const s = await this.get();
    return {
      ageRecipient: s.ageRecipient, includeMedia: s.includeMedia, includeLogs: s.includeLogs, hour: s.hour, keepDays: s.keepDays,
      destination: s.destination, hasDestinationSecret: !!s.destinationSecret, updatedAt: s.updatedAt ?? null,
      providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, ...p })),
    };
  }

  async save(user: AuthUser, input: SettingsInput, ip?: string) {
    const s = await this.get();
    if (input.ageRecipient !== undefined) {
      const r = input.ageRecipient?.trim() || null;
      if (r && !AGE_RECIPIENT.test(r)) throw new BadRequestException('Chave pública inválida: deve começar com age1 (gerada pelo age-keygen ou pelo botão "Gerar par de chaves")');
      s.ageRecipient = r;
    }
    if (input.includeMedia !== undefined) s.includeMedia = input.includeMedia;
    if (input.includeLogs !== undefined) s.includeLogs = input.includeLogs;
    if (input.hour !== undefined) s.hour = input.hour;
    if (input.keepDays !== undefined) s.keepDays = input.keepDays;
    if (input.destinationSecret) s.destinationSecret = input.destinationSecret;
    if (input.destination) {
      const d = input.destination;
      if (d.type === 's3') {
        const err = !d.endpoint ? 'Informe o endereço do armazenamento' : webhookUrlError(d.endpoint);
        if (err) throw new BadRequestException(`Endereço do armazenamento: ${err}`);
        if (/\{(region|account)\}/.test(d.endpoint!)) throw new BadRequestException('Troque {region} ou {account} no endereço pelos dados da sua conta');
        if (!d.bucket || !d.accessKey) throw new BadRequestException('Informe o bucket e a access key');
        if (!s.destinationSecret) throw new BadRequestException('Informe a secret key do armazenamento');
        s.destination = {
          type: 's3', provider: d.provider ?? 'other', endpoint: d.endpoint!.replace(/\/+$/, ''), region: d.region || 'us-east-1', bucket: d.bucket,
          prefix: (d.prefix ?? '').replace(/^\/+/, '').replace(/([^/])$/, '$1/'), accessKey: d.accessKey, pathStyle: d.pathStyle ?? true, keepDays: d.keepDays ?? 30,
        };
      } else {
        s.destination = { type: 'none' };
        s.destinationSecret = null;
      }
    }
    // Para a nuvem só vai backup cifrado: a chave privada fica com você, o provedor guarda só dados ilegíveis.
    if (s.destination.type === 's3' && !s.ageRecipient) throw new BadRequestException('Para enviar à nuvem, configure antes a criptografia (chave pública age)');
    await this.settings.save(s);
    await this.audit.log({
      tenantId: user.tenantId, userId: user.id, action: 'backup.settings', entity: 'backup', ip,
      meta: { includeMedia: s.includeMedia, includeLogs: s.includeLogs, hour: s.hour, keepDays: s.keepDays, encrypted: !!s.ageRecipient,
        destination: s.destination.type === 's3' ? `${s.destination.provider}:${s.destination.bucket}` : 'none', secretChanged: !!input.destinationSecret },
    });
    return this.view();
  }

  /** Gera um par de chaves age: guarda só a pública e devolve a privada uma única vez, para o administrador baixar. */
  async generateKeypair(user: AuthUser, ip?: string) {
    const identity = await generateX25519Identity();
    const recipient = await identityToRecipient(identity);
    const s = await this.get();
    s.ageRecipient = recipient;
    await this.settings.save(s);
    await this.audit.log({ tenantId: user.tenantId, userId: user.id, action: 'backup.keypair', entity: 'backup', ip, meta: { recipient } });
    return { recipient, identity };
  }

  private client(s: BackupSettings) {
    const d = s.destination;
    if (d.type !== 's3' || !s.destinationSecret) return null;
    return new S3Client({
      endpoint: d.endpoint!, region: d.region || 'us-east-1', bucket: d.bucket!, accessKey: d.accessKey!, secretKey: s.destinationSecret,
      pathStyle: d.pathStyle ?? true, prefix: d.prefix ?? '',
    });
  }

  /** Destino configurado, com um identificador que muda quando ele muda (cópia contínua do banco). */
  async destination() {
    const s = await this.get();
    const client = this.client(s);
    return client && { client, id: [s.destination.endpoint, s.destination.bucket, s.destination.prefix].join('|') };
  }

  /** Grava, lê e apaga um arquivo pequeno no destino. */
  async test() {
    const s = await this.get();
    const c = this.client(s);
    if (!c) throw new BadRequestException('Configure o destino na nuvem primeiro');
    const key = `.omnidesk-teste-${Date.now()}`;
    const body = Buffer.from(`teste de backup do OmniDesk ${new Date().toISOString()}`);
    try {
      await c.put(key, body);
      const back = await c.get(key);
      await c.delete(key);
      if (!back.equals(body)) return { ok: false, error: 'O arquivo lido não confere com o gravado' };
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Reenvia um backup que falhou (ou que ainda não foi para a nuvem). */
  async retry(id: string) {
    const run = await this.runs.findOneBy({ id });
    if (!run) throw new NotFoundException('Backup não encontrado');
    if (run.status !== 'ok' || !run.label) throw new BadRequestException('Só backups concluídos podem ir para a nuvem');
    if (!this.client(await this.get())) throw new BadRequestException('Configure o destino na nuvem primeiro');
    await this.runs.update(id, { uploadStatus: 'pending', uploadAttempts: 0, uploadNextAt: null, uploadError: null });
    void this.tick();
    return { ok: true };
  }

  async tick() {
    if (this.busy || !config.backupDir) return;
    this.busy = true;
    try {
      for (;;) {
        // Um envio por vez; com várias instâncias da API, o SKIP LOCKED evita enviar o mesmo backup duas vezes.
        const res: unknown[] = await this.runs.query(
          `UPDATE backup_runs SET "uploadStatus" = 'uploading' WHERE id = (
             SELECT id FROM backup_runs WHERE "uploadStatus" = 'pending' AND ("uploadNextAt" IS NULL OR "uploadNextAt" <= now())
             ORDER BY "finishedAt" LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`,
        );
        // UPDATE ... RETURNING no Postgres volta como [linhas, quantidade].
        const rows = (Array.isArray(res[0]) ? res[0] : res) as { id: string }[];
        const id = rows[0]?.id;
        if (!id) break;
        await this.upload(id);
      }
      await this.expireRemote();
    } catch (err) {
      this.logger.warn(`Envio de backup: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async upload(id: string) {
    const run = await this.runs.findOneByOrFail({ id });
    const s = await this.get();
    const c = this.client(s);
    const fail = async (msg: string, final = false) => {
      const attempts = run.uploadAttempts + 1;
      const giveUp = final || attempts > RETRY_MS.length;
      await this.runs.update(id, {
        uploadStatus: giveUp ? 'failed' : 'pending', uploadAttempts: attempts, uploadError: msg.slice(0, 500),
        uploadNextAt: giveUp ? null : new Date(Date.now() + RETRY_MS[attempts - 1]),
      });
      this.logger.warn(`Backup ${run.label} não foi para a nuvem (${attempts}ª tentativa): ${msg}`);
    };
    if (!c) return fail('Destino na nuvem não configurado', true);
    if (!run.encrypted) return fail('Backup sem criptografia não é enviado para a nuvem', true);
    const files = [...(run.components ?? []).map((x) => x.file), `manifest_${run.label}.json`, `checksums_${run.label}.sha256`];
    const parts = run.mediaParts ?? [];
    const missing = [...parts.map((p) => p.file), ...files].find((f) => !existsSync(join(config.backupDir!, f)));
    if (missing) return fail(`Arquivo ${missing} não está mais no servidor`, true);
    const d = s.destination;
    try {
      // Partes de anexos: vão uma vez só. As que já estão lá, inteiras, servem também a este backup.
      for (const p of parts) {
        const key = `${PARTS_FOLDER}/${p.file}`;
        if ((await c.size(key)) !== Number(p.bytes)) await c.putFile(key, join(config.backupDir!, p.file), PART_BYTES);
      }
      // Manifesto por último: quem baixar sabe que o backup está completo se ele estiver lá.
      for (const f of files) await c.putFile(`${run.label}/${f}`, join(config.backupDir!, f), PART_BYTES);
      await this.runs.update(id, {
        uploadStatus: 'done', uploadedAt: new Date(), uploadError: null, uploadNextAt: null, uploadAttempts: run.uploadAttempts + 1,
        remote: `${PROVIDERS[d.provider ?? 'other']?.label ?? 'S3'} · ${d.bucket}/${d.prefix ?? ''}${run.label}/`.slice(0, 400),
      });
      this.logger.log(`Backup ${run.label} enviado para a nuvem (${d.bucket})`);
    } catch (err) {
      await fail((err as Error).message);
    }
  }

  /** Apaga da nuvem os backups mais antigos que o prazo do destino (0 = guarda para sempre). */
  private async expireRemote() {
    const s = await this.get();
    const c = this.client(s);
    const days = s.destination.keepDays ?? 0;
    if (!c || days <= 0) return;
    // O mais recente nunca sai: se os backups pararem de rodar, a última cópia boa continua na nuvem.
    const [last] = await this.runs.find({ where: { uploadStatus: 'done' }, order: { uploadedAt: 'DESC' }, take: 1 });
    const old = await this.runs.find({ where: { uploadStatus: 'done', uploadedAt: LessThan(new Date(Date.now() - days * 86_400_000)), label: Not(IsNull()) }, order: { uploadedAt: 'ASC' }, take: 20 });
    for (const run of old) {
      if (run.id === last?.id) continue;
      try {
        const files = [...(run.components ?? []).map((x) => x.file), `manifest_${run.label}.json`, `checksums_${run.label}.sha256`];
        for (const f of files) await c.delete(`${run.label}/${f}`);
        // Parte de anexos só sai quando nenhum outro backup que está (ou está indo) para a nuvem precisa dela.
        const used: { file: string }[] = await this.runs.query(
          `SELECT DISTINCT p->>'file' AS file FROM backup_runs r, jsonb_array_elements(r."mediaParts") p
            WHERE r.id <> $1 AND r."uploadStatus" IN ('pending', 'uploading', 'done')`, [run.id]);
        const keep = new Set(used.map((u) => u.file));
        for (const p of run.mediaParts ?? []) if (!keep.has(p.file)) await c.delete(`${PARTS_FOLDER}/${p.file}`);
        await this.runs.update(run.id, { uploadStatus: 'expired' });
      } catch (err) {
        this.logger.warn(`Não consegui apagar o backup ${run.label} da nuvem: ${(err as Error).message}`);
      }
    }
  }
}
