import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RedisService } from '../common/redis.service.js';
import { Tenant } from '../entities/index.js';
import type { InboundGuardSettings, TenantSettings } from '../entities/tenant.entity.js';
import type { MessageType } from '../entities/message.entity.js';

const KINDS = ['image', 'audio', 'video', 'document'] as const;
export const MAX_INBOUND_TEXT = 8_000;

/** Domínios comuns (com ".br" e variações) que aparecem em links sem "http://" no WhatsApp: também passam pela lista. */
const BARE_TLD = 'com|net|org|edu|gov|br|io|me|ly|gl|co|info|biz|xyz|top|click|link|app|dev|site|online|store|shop|cc|tk|ru|cn|ws|to|be|im|gd|is|ink|page|live|club|cloud|zip|mov';
const URL_RE = new RegExp(String.raw`(?<![@\w.\-/])(?:https?:\/\/|www\.)[^\s<>"'\])]+|(?<![@\w.\-/])(?:[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.)+(?:${BARE_TLD})(?:\.[a-z]{2})?(?![a-z0-9\-])(?::\d+)?(?:\/[^\s<>"'\])]*)?`, 'gi');

export function inboundOf(s?: TenantSettings): InboundGuardSettings {
  const f = s?.inbound?.files;
  const l = s?.inbound?.links;
  const domains = [...new Set((l?.domains ?? []).map((d) => normalizeDomain(d)).filter((d): d is string => !!d))].slice(0, 200);
  return {
    files: {
      maxMB: Math.min(Math.max(Math.floor(f?.maxMB ?? 16), 1), 16),
      perMinute: Math.min(Math.max(Math.floor(f?.perMinute ?? 8), 0), 1000),
      dailyMB: Math.min(Math.max(Math.floor(f?.dailyMB ?? 200), 0), 100_000),
      allow: f?.allow ? KINDS.filter((k) => f.allow.includes(k)) : [...KINDS],
    },
    links: { mode: l?.mode === 'whitelist' ? 'whitelist' : 'off', domains },
  };
}

/** "https://www.Exemplo.com.br/x" → "exemplo.com.br". Devolve null se não parecer um domínio. */
export function normalizeDomain(raw: string): string | null {
  let h = String(raw ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '');
  h = h.split(/[/?#]/)[0]!.replace(/:\d+$/, '').replace(/^\*\./, '').replace(/\.$/, '');
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h) ? h : null;
}

/** Domínio de verdade do link (`https://confiavel.com@golpe.com` é golpe.com), ou o texto do endereço quando não é um domínio (IP, formato estranho). */
function hostOf(link: string): { host: string | null; label: string } {
  const clean = link.replace(/[.,;:!?]+$/, '');
  try {
    const u = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    const host = normalizeDomain(u.hostname);
    return { host, label: host ?? u.hostname.slice(0, 60) };
  } catch { return { host: null, label: 'endereço inválido' }; }
}
export const allowedHost = (host: string, domains: string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`));

/** Entrada dos canais: limites de arquivos recebidos e lista de links permitidos. */
@Injectable()
export class InboundGuardService {
  constructor(@InjectRepository(Tenant) private readonly tenants: Repository<Tenant>, private readonly redis: RedisService) {}

  async settings(tenantId: string) {
    return inboundOf((await this.tenants.findOneBy({ id: tenantId }))?.settings);
  }

  /** Devolve o motivo da recusa (texto para o atendente) ou null se o arquivo pode entrar. Conta o arquivo mesmo quando recusa: inundação de arquivos não escapa. */
  async checkFile(cfg: InboundGuardSettings, contactId: string, file: { buffer: Buffer; mimeType: string }, kind: MessageType | null): Promise<string | null> {
    const f = cfg.files;
    try {
      if (f.perMinute > 0 && (await this.redis.hit(`inb:f:${contactId}`, 60)) > f.perMinute) return `muitos arquivos em pouco tempo (limite: ${f.perMinute} por minuto)`;
      if (f.dailyMB > 0) {
        const key = `inb:b:${contactId}:${new Date().toISOString().slice(0, 10)}`;
        const res = await this.redis.client.multi().incrby(key, file.buffer.length).expire(key, 90_000, 'NX').exec();
        if (Number(res?.[0]?.[1] ?? 0) > f.dailyMB * 1_048_576) return `cota diária de arquivos do cliente esgotada (${f.dailyMB} MB)`;
      }
    } catch { /* Redis fora do ar: não derruba o atendimento */ }
    if (file.buffer.length > f.maxMB * 1_048_576) return `arquivo maior que ${f.maxMB} MB`;
    if (!kind) return `tipo de arquivo não permitido (${file.mimeType.split(';')[0]})`;
    if (!f.allow.includes(kind as (typeof KINDS)[number])) return `este tipo de arquivo (${kind}) não é aceito neste atendimento`;
    return null;
  }

  /** Remove da mensagem os links fora da lista permitida. */
  filterLinks(cfg: InboundGuardSettings, text: string | null | undefined): { text: string | null | undefined; blocked: string[] } {
    if (!text) return { text, blocked: [] };
    let body = text.length > MAX_INBOUND_TEXT ? `${text.slice(0, MAX_INBOUND_TEXT)}…` : text;
    if (cfg.links.mode !== 'whitelist') return { text: body, blocked: [] };
    const blocked: string[] = [];
    body = body.replace(URL_RE, (m) => {
      const { host, label } = hostOf(m);
      if (host && allowedHost(host, cfg.links.domains)) return m;
      if (!blocked.includes(label)) blocked.push(label);
      return `[link removido: ${label}]`;
    });
    return { text: body, blocked };
  }
}
