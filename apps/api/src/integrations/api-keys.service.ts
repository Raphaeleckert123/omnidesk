import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import { buildAllowList, ipInList } from '../common/network.js';
import type { AuthUser } from '../common/types.js';
import { ApiKey } from '../entities/index.js';

export const API_KEY_PREFIX = 'odk_';
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export const looksLikeApiKey = (v: string | undefined): v is string => !!v && v.startsWith(API_KEY_PREFIX) && v.length >= 20 && v.length <= 100;

interface Cached { key: ApiKey | null; at: number }
const TTL_MS = 10_000;

/** Chaves da API pública: geração, conferência (com cache curto) e revogação. */
@Injectable()
export class ApiKeysService {
  private readonly cache = new Map<string, Cached>();

  constructor(@InjectRepository(ApiKey) private readonly keys: Repository<ApiKey>) {}

  /** Gera uma chave nova. Devolve a chave em claro (mostrada uma única vez) e o registro. */
  async create(tenantId: string, createdBy: string, dto: { name: string; scopes: string[]; allowedIps: string[] }) {
    const secret = API_KEY_PREFIX + randomBytes(30).toString('base64url');
    const row = await this.keys.save(this.keys.create({
      tenantId, createdBy, name: dto.name, scopes: dto.scopes, allowedIps: dto.allowedIps, prefix: secret.slice(0, 12), keyHash: hashKey(secret),
    }));
    return { key: secret, row };
  }

  async revoke(tenantId: string, id: string) {
    const r = await this.keys.update({ id, tenantId, revokedAt: IsNull() }, { revokedAt: new Date() });
    this.cache.clear();
    return (r.affected ?? 0) > 0;
  }

  /** Confere a chave e o IP. Devolve o "usuário" da integração (vê todos os atendimentos da empresa). */
  async verify(secret: string, ip: string | undefined): Promise<AuthUser | null> {
    const h = hashKey(secret);
    let hit = this.cache.get(h);
    if (!hit || Date.now() - hit.at > TTL_MS) {
      hit = { key: await this.keys.findOneBy({ keyHash: h }), at: Date.now() };
      this.cache.set(h, hit);
      if (this.cache.size > 5_000) this.cache.clear();
    }
    const k = hit.key;
    if (!k || k.revokedAt) return null;
    if (k.allowedIps.length && !ipInList(buildAllowList(k.allowedIps.join(' '), 'IPs da chave'), ip)) return null;
    if (!k.lastUsedAt || Date.now() - new Date(k.lastUsedAt).getTime() > 60_000) {
      k.lastUsedAt = new Date();
      void this.keys.update(k.id, { lastUsedAt: k.lastUsedAt }).catch(() => undefined);
    }
    return { id: k.createdBy, tenantId: k.tenantId, role: 'supervisor', name: `API: ${k.name}`, apiKey: { id: k.id, name: k.name, scopes: k.scopes } };
  }
}
