import { BlockList, isIP } from 'node:net';
import { embeddedIpv4, ipv6Bytes } from './ip.js';
import { lookup } from 'node:dns';
import { lookup as lookupAsync } from 'node:dns/promises';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

/**
 * Requisições HTTP feitas por fluxos configurados pelos clientes.
 * Bloqueia endereços internos (proteção contra SSRF), inclusive quando o DNS muda entre a checagem e a conexão,
 * não segue redirecionamentos e limita tempo e tamanho da resposta.
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
// IPv6: não especificado/loopback/compatível (::/96), privado (ULA), link-local, site-local (obsoleto),
// multicast, NAT64 (global e local), descarte, Teredo, documentação, ORCHID e 6to4.
for (const [net, prefix] of [
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2001:10::', 28], ['2001:20::', 28], ['2002::', 16],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address.split('%')[0]!);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return true;
  const bytes = ipv6Bytes(address);
  if (!bytes) return true;
  // Qualquer formato que embuta um IPv4 (mapeado, em hexadecimal, 6to4, NAT64) é julgado pelo IPv4.
  const v4 = embeddedIpv4(bytes);
  if (v4 && blocked.check(v4, 'ipv4')) return true;
  if (bytes[0] === 0 && bytes[1] === 0 && bytes.slice(2, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return false;
  const canonical = Array.from({ length: 8 }, (_, i) => ((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!).toString(16)).join(':');
  return blocked.check(canonical, 'ipv6');
}

/** Lê uma lista de hosts de uma variável de ambiente (separados por vírgula). */
export function hostsFromEnv(name: string): Set<string> {
  return new Set((process.env[name] ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
}

/** Hosts internos liberados explicitamente pelo administrador do servidor (ex.: ERP na rede local). */
const flowAllowed = () => hostsFromEnv('FLOW_HTTP_ALLOWED_HOSTS');

/** Um agente HTTP por lista de exceções: resolve o DNS e recusa IPs internos que não estejam liberados. */
function guardedAgent(allowed: () => Set<string>) {
  return new Agent({
    connect: {
      lookup(hostname, options, cb) {
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return cb(err, '', 0);
          const list = addresses as { address: string; family: number }[];
          const bypass = allowed().has(hostname.toLowerCase());
          const bad = list.find((a) => isBlockedAddress(a.address));
          if (bad && !bypass) return cb(new Error(`Endereço interno bloqueado (${bad.address})`), '', 0);
          if ((options as { all?: boolean }).all) return (cb as any)(null, list);
          cb(null, list[0]!.address, list[0]!.family);
        });
      },
    },
  });
}

const agents = new Map<string, Agent>();
function agentFor(allowEnv: string) {
  let a = agents.get(allowEnv);
  if (!a) agents.set(allowEnv, (a = guardedAgent(allowEnv === 'FLOW_HTTP_ALLOWED_HOSTS' ? flowAllowed : () => hostsFromEnv(allowEnv))));
  return a;
}

/**
 * Proxy de saída opcional (OUTBOUND_PROXY_URL), para servidores que só acessam a internet por um proxy corporativo.
 * Hosts públicos passam pelo proxy depois de conferir o DNS; hosts internos liberados nunca passam pelo proxy.
 */
let proxyAgent: { uri: string; agent: ProxyAgent } | null = null;
function outboundProxy(): ProxyAgent | null {
  const uri = process.env.OUTBOUND_PROXY_URL?.trim();
  if (!uri) return null;
  if (proxyAgent?.uri !== uri) proxyAgent = { uri, agent: new ProxyAgent({ uri }) };
  return proxyAgent.agent;
}

async function assertPublicHost(host: string) {
  const list = isIP(host) ? [{ address: host }] : await lookupAsync(host, { all: true });
  const bad = list.find((a) => isBlockedAddress(a.address));
  if (bad) throw new Error(`Endereço interno bloqueado (${bad.address})`);
}

export interface SafeResponse { status: number; ok: boolean; body: unknown }

export async function safeFetch(
  url: string,
  init: {
    method: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs?: number; maxBytes?: number;
    /** Variável de ambiente com os hosts internos liberados para esta chamada (padrão: a dos fluxos). */
    allowEnv?: string;
  },
): Promise<SafeResponse> {
  const allowEnv = init.allowEnv ?? 'FLOW_HTTP_ALLOWED_HOSTS';
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Apenas http e https são permitidos');
  if (parsed.username || parsed.password) throw new Error('Credenciais na URL não são permitidas');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isBlockedAddress(host) && !hostsFromEnv(allowEnv).has(host)) throw new Error(`Endereço interno bloqueado (${host})`);

  const proxy = hostsFromEnv(allowEnv).has(host.toLowerCase()) ? null : outboundProxy();
  if (proxy) await assertPublicHost(host);

  const res = await undiciFetch(parsed, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    dispatcher: proxy ?? agentFor(allowEnv),
    signal: AbortSignal.timeout(init.timeoutMs ?? 8000),
  });

  // Lê a resposta com limite de tamanho.
  const max = init.maxBytes ?? 1_000_000;
  const chunks: Buffer[] = [];
  let total = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > max) throw new Error('Resposta grande demais');
      chunks.push(Buffer.from(chunk));
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* resposta não é JSON */ }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, body };
}
