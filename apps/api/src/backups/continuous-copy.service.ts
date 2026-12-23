import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { RedisService } from '../common/redis.service.js';
import { MediaService } from '../media/media.service.js';
import type { S3Client, S3Object } from '../media/s3.js';
import { BackupCloudService } from './backup-cloud.service.js';

const TICK_MS = Math.max(300, Number(process.env.BACKUP_CONTINUOUS_TICK_MS) || 10_000);
/** De quanto em quanto tempo relê o que está na nuvem e apaga o que passou do prazo. */
const LIST_MS = Math.max(300, Number(process.env.BACKUP_CONTINUOUS_LIST_MS) || 3_600_000);
const PART_BYTES = Math.max(1024, Number(process.env.BACKUP_UPLOAD_PART_BYTES) || 64 << 20);
const LEASE_MS = 60_000;
const FOLDER = 'continuo';
const MEDIA = `${FOLDER}/anexos/`;
const K = { leader: 'backup:continuo:lider', cloud: 'backup:continuo:nuvem', media: 'backup:continuo:anexos' };

const SEGMENT = /^([0-9A-F]{24})\.gz\.age$/;
const HISTORY = /^[0-9A-F]{8}\.history(\.gz)?\.age$/;
const BASE = /^base_(\d{4}-\d{2}-\d{2}_\d{6})\.json$/;

/** Situação escrita pelo serviço `wal` (deploy/wal.sh) em backups/continuo/estado.json. */
interface LocalState {
  on: boolean;
  system: string;
  checkedAt: string | null;
  from: string | null;
  until: string | null;
  base: string | null;
  makingBase: boolean;
  encrypted: boolean;
  days: number;
  error: string;
}

/** O que já está na nuvem, guardado no Redis para o painel (qualquer motor pode responder). */
interface CloudState {
  until: string | null;
  bases: number;
  error: string | null;
}

interface MediaState {
  pending: number;
  /** Já há na nuvem um backup com os anexos anteriores: junto com estes, não falta nenhum. */
  complete: boolean;
  error: string | null;
}

/**
 * Cópia contínua do banco: o serviço `wal` recebe o diário do Postgres e grava os trechos, cifrados, na pasta de
 * backups; aqui eles vão para a nuvem assim que ficam prontos. Um motor por vez cuida disso. Sem estado próprio: o que
 * falta enviar é a diferença entre a pasta e o bucket, e repetir um envio não faz mal.
 *
 * Os anexos e gravações que chegam entre um backup diário e outro vão junto, como estão no disco (cifrados com a
 * DATA_ENCRYPTION_KEY, que só sai do servidor dentro do backup cifrado), e saem da nuvem quando um backup os leva.
 */
@Injectable()
export class ContinuousCopyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('CopiaContinua');
  private readonly id = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private sendingBase = false;
  private sendingMedia = false;
  /** Até onde os anexos novos já foram; null = começa do último backup enviado. */
  private mediaFrom: Date | null = null;
  /** Arquivos que já estão no destino atual. */
  private sent = new Set<string>();
  private target = '';
  private listedAt = 0;
  private canList = true;
  private lastError = '';

  constructor(
    private readonly redis: RedisService,
    private readonly cloud: BackupCloudService,
    private readonly media: MediaService,
    private readonly db: DataSource,
  ) {}

  onModuleInit() {
    if (config.backupDir) this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private get dir() {
    return join(config.backupDir!, FOLDER);
  }

  private async local(): Promise<LocalState | null> {
    if (!config.backupDir) return null;
    try {
      const s = JSON.parse(await readFile(join(this.dir, 'estado.json'), 'utf8')) as LocalState;
      return s.on === false || /^\d{1,20}$/.test(s.system) ? s : { ...s, system: '' };
    } catch {
      return null;
    }
  }

  /** Para o painel. null = serviço não instalado (instalação simples, sem o docker-compose.prod.yml). */
  async view() {
    const s = await this.local();
    if (!s) return null;
    const [cloud, media] = (await this.redis.client.mget(K.cloud, K.media).catch(() => [null, null]))
      .map((x) => JSON.parse(x ?? 'null') as unknown) as [CloudState | null, MediaState | null];
    return {
      on: s.on, days: s.days, from: s.from, until: s.until, makingBase: s.makingBase, encrypted: s.encrypted, error: s.error || null,
      stopped: s.on && (!s.checkedAt || Date.now() - Date.parse(s.checkedAt) > 3 * 60_000),
      cloud: cloud && { until: cloud.until, error: cloud.error, media },
    };
  }

  private async leader(): Promise<boolean> {
    const r = this.redis.client;
    if ((await r.set(K.leader, this.id, 'PX', LEASE_MS, 'NX')) === 'OK') {
      this.listedAt = 0; // acabou de assumir: relê a nuvem antes de confiar na memória
      return true;
    }
    if ((await r.get(K.leader)) !== this.id) return false;
    await r.pexpire(K.leader, LEASE_MS);
    return true;
  }

  private async report(state: CloudState | null) {
    if (state) await this.redis.client.set(K.cloud, JSON.stringify(state), 'EX', 7 * 86_400);
    else await this.redis.client.del(K.cloud);
    const error = state?.error ?? '';
    if (error && error !== this.lastError) this.logger.warn(`Cópia contínua não está indo para a nuvem: ${error}`);
    else if (!error && this.lastError) this.logger.log('Cópia contínua voltou a ir para a nuvem');
    this.lastError = error;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    let previous: CloudState | null = null;
    try {
      const s = await this.local(); // lido antes da pasta: tudo até `until` já está nela
      if (!s?.on || !s.system || !(await this.leader())) return;
      const dest = await this.cloud.destination();
      if (!dest || !s.encrypted) {
        await this.redis.client.del(K.media);
        return await this.report(null);
      }
      previous = JSON.parse((await this.redis.client.get(K.cloud)) ?? 'null') as CloudState | null;
      if (dest.id !== this.target) {
        this.target = dest.id;
        this.sent.clear();
        this.mediaFrom = null;
        this.listedAt = 0;
      }
      const folder = join(this.dir, s.system);
      const names = (await readdir(folder)).sort();
      if (Date.now() - this.listedAt > LIST_MS) await this.refresh(dest.client, s);
      const prefix = `${FOLDER}/${s.system}/`;

      const pending = names.filter((n) => (SEGMENT.test(n) || HISTORY.test(n)) && !this.sent.has(prefix + n));
      for (let i = 0; i < pending.length; i += 4) {
        await Promise.all(pending.slice(i, i + 4).map((n) => this.send(dest.client, prefix + n, join(folder, n))));
        if (!(await this.leader())) return;
      }
      const bases = names.filter((n) => BASE.test(n));
      void this.sendBases(dest.client, prefix, folder, bases);
      void this.sendMedia(dest.client);
      const ready = bases.filter((n) => this.sent.has(prefix + n)).length;
      await this.report({
        until: ready ? s.until : null, bases: ready,
        error: this.canList ? null : 'A chave de acesso não pode listar o bucket: os trechos antigos não são apagados da nuvem e os anexos do dia não vão',
      });
    } catch (err) {
      await this.report({ until: previous?.until ?? null, bases: previous?.bases ?? 0, error: (err as Error).message.slice(0, 300) }).catch(() => undefined);
    } finally {
      this.busy = false;
    }
  }

  private async send(c: S3Client, key: string, path: string) {
    // Sem permissão de listar, pergunta um a um se já está lá.
    if (this.canList || (await c.size(key)) !== (await stat(path)).size) {
      try {
        await c.putFile(key, path, PART_BYTES);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // venceu e saiu da pasta neste meio tempo
        throw err;
      }
    }
    this.sent.add(key);
  }

  /** As cópias-base são grandes: vão à parte, para os trechos do diário não esperarem. O .json vai por último. */
  private async sendBases(c: S3Client, prefix: string, folder: string, bases: string[]) {
    const pending = bases.filter((n) => !this.sent.has(prefix + n));
    if (this.sendingBase || !pending.length) return;
    this.sendingBase = true;
    try {
      for (const n of pending.reverse()) {
        const { file } = JSON.parse(await readFile(join(folder, n), 'utf8')) as { file: string };
        if (!/^base_[\d_-]+\.tar\.gz\.age$/.test(file)) continue; // cópia sem criptografia não sai do servidor
        await this.send(c, prefix + file, join(folder, file));
        if (this.sent.has(prefix + file)) await this.send(c, prefix + n, join(folder, n));
      }
    } catch (err) {
      this.logger.warn(`Cópia-base do banco não foi para a nuvem (tenta de novo): ${(err as Error).message}`);
    } finally {
      this.sendingBase = false;
    }
  }

  /** Anexos ainda fora de um backup que já esteja na nuvem. null = o painel manda não copiar anexos. */
  private async mediaSince(): Promise<{ since: Date; complete: boolean } | null> {
    if (!(await this.cloud.get()).includeMedia) return null;
    // Folga de 2 minutos: o anexo pode ter sido registrado um pouco antes de o arquivo aparecer na pasta.
    const [r] = await this.db.query<{ since: Date; complete: boolean }[]>(
      `SELECT coalesce(max("startedAt"), now() - interval '1 day') - interval '2 minutes' AS since, max("startedAt") IS NOT NULL AS complete
         FROM backup_runs WHERE status = 'ok' AND "uploadStatus" = 'done' AND "mediaParts" IS NOT NULL`,
    );
    return r!;
  }

  private newMedia(since: Date) {
    return this.db.query<{ key: string; at: Date }[]>(
      `SELECT "storageKey" AS key, "createdAt" AS at FROM media WHERE "createdAt" > $1 AND "storageKey" NOT LIKE 's3:%' ORDER BY "createdAt"`, [since],
    );
  }

  /** Também à parte: um vídeo grande não atrasa o diário do banco. */
  private async sendMedia(c: S3Client) {
    if (this.sendingMedia || !this.canList) return; // sem listar, não daria para apagar de lá o que sair do sistema
    this.sendingMedia = true;
    let pending: string[] = [];
    let complete = false;
    const report = (error: string | null) => this.redis.client.set(K.media, JSON.stringify({ pending: pending.length, complete, error } satisfies MediaState), 'EX', 7 * 86_400);
    try {
      const start = await this.mediaSince();
      if (!start) return void (await this.redis.client.del(K.media));
      complete = start.complete;
      const from = this.mediaFrom && this.mediaFrom > start.since ? this.mediaFrom : start.since;
      const rows = await this.newMedia(from);
      pending = rows.map((r) => r.key).filter((k) => !this.sent.has(MEDIA + k));
      while (pending.length) {
        await report(null);
        await Promise.all(pending.slice(0, 8).map(async (k) => {
          const path = await this.media.sealedPath(k);
          if (path) await this.send(c, MEDIA + k, path);
        }));
        pending = pending.slice(8);
        if (!(await this.leader())) return;
      }
      const last = rows.at(-1)?.at;
      if (last) this.mediaFrom = new Date(last.getTime() - 120_000);
      await report(null);
    } catch (err) {
      await report((err as Error).message.slice(0, 300)).catch(() => undefined);
    } finally {
      this.sendingMedia = false;
    }
  }

  /** Tira da nuvem os anexos que um backup já levou e os que saíram do sistema (LGPD, prazo de guarda). */
  private async cleanMedia(c: S3Client, all: S3Object[]) {
    const there = all.filter((o) => o.key.startsWith(MEDIA)).map((o) => o.key);
    this.mediaFrom = null;
    if (!there.length) return;
    const start = await this.mediaSince(); // consultado depois de listar: um anexo que chegou agora não é apagado
    const keep = new Set(start ? (await this.newMedia(start.since)).map((r) => MEDIA + r.key) : []);
    await this.drop(c, there.filter((k) => !keep.has(k)));
  }

  private async drop(c: S3Client, keys: string[]) {
    for (let i = 0; i < keys.length; i += 8) {
      const batch = keys.slice(i, i + 8);
      await Promise.all(batch.map((k) => c.delete(k)));
      batch.forEach((k) => this.sent.delete(k));
      if (!(await this.leader())) return;
    }
  }

  /** Relê o que está na nuvem e apaga o que passou do prazo. */
  private async refresh(c: S3Client, s: LocalState) {
    let all: S3Object[];
    try {
      all = await c.list(`${FOLDER}/`);
      this.canList = true;
    } catch (err) {
      if ((err as { status?: number }).status !== 403) throw err;
      if (this.canList) this.sent.clear(); // só na primeira vez: daí em diante confia no que já conferiu
      this.canList = false;
      this.listedAt = Date.now();
      return;
    }
    this.sent = new Set(all.map((o) => o.key));
    this.listedAt = Date.now();
    await this.cleanMedia(c, all);

    const limit = Date.now() - s.days * 86_400_000;
    const systems = new Map<string, S3Object[]>();
    for (const o of all) {
      const id = /^continuo\/(\d{1,20})\//.exec(o.key)?.[1];
      if (id) systems.set(id, [...(systems.get(id) ?? []), o]);
    }
    const current = systems.get(s.system) ?? [];
    if (!current.some((o) => BASE.test(o.key.split('/').pop()!))) return;
    const drop: string[] = [];
    // Banco anterior (servidor trocado): sai quando nada novo chega nele há mais tempo que o prazo.
    for (const [id, list] of systems) if (id !== s.system && list.every((o) => o.modified < limit - 86_400_000)) drop.push(...list.map((o) => o.key));
    // Do banco atual fica a cópia-base mais nova que já existia no começo do prazo, e tudo dali para frente.
    const keep = current.filter((o) => BASE.test(o.key.split('/').pop()!) && o.modified <= limit).sort((a, b) => (a.key < b.key ? 1 : -1))[0];
    if (keep) {
      const { startWal } = JSON.parse((await c.get(keep.key)).toString('utf8')) as { startWal: string };
      const label = keep.key.split('/').pop()!.slice(0, 22);
      if (/^[0-9A-F]{24}$/.test(startWal)) {
        for (const o of current) {
          const n = o.key.split('/').pop()!;
          if (n.startsWith('base_') ? n.slice(0, 22) < label : SEGMENT.test(n) && n.slice(0, 24) < startWal) drop.push(o.key);
        }
      }
    }
    await this.drop(c, drop);
  }
}
