import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { BlockList, isIP } from 'node:net';

type TrustFn = (addr: string, hop: number) => boolean;
const require = createRequire(import.meta.url);
const proxyaddr = require('proxy-addr') as { (req: IncomingMessage, trust: TrustFn): string; compile(v: string[]): TrustFn };

/**
 * Quais proxies podem informar o IP do cliente (X-Forwarded-For). A mesma regra vale para HTTP e WebSocket.
 * TRUST_PROXY: lista de endereços/faixas ("loopback, uniquelocal") ou número de saltos ("1").
 */
function compileTrust(raw: string): TrustFn {
  const v = raw.trim();
  if (/^\d+$/.test(v)) { const n = Number(v); return (_a, i) => i < n; }
  if (v === 'false' || v === '') return () => false;
  return proxyaddr.compile(v.split(/[,\s]+/).filter(Boolean));
}
export const trustProxy = compileTrust(process.env.TRUST_PROXY ?? 'loopback, uniquelocal');
export const clientIpOf = (req: IncomingMessage) => proxyaddr(req, trustProxy);

// ---------------------------------------------------------------------------------------------
// Acesso ao painel só pela rede da empresa / VPN (PANEL_ALLOWED_NETWORKS).
// ---------------------------------------------------------------------------------------------

/** Mesmo conjunto do "private_ranges" do Caddy, para as duas camadas concordarem. */
const PRIVATE_RANGES = ['192.168.0.0/16', '172.16.0.0/12', '10.0.0.0/8', '127.0.0.0/8', 'fd00::/8', '::1/128'];

/** Rotas que precisam ficar abertas para a internet: webchat do site, webhook do WhatsApp, mídia assinada, saúde. */
const PUBLIC_PREFIXES = ['/api/public/', '/api/webhooks/', '/api/media/', '/api/health', '/widget.js', '/socket.io/'];
export const isPublicPath = (path: string) => PUBLIC_PREFIXES.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p));

export function buildAllowList(raw: string | undefined, label = 'PANEL_ALLOWED_NETWORKS'): BlockList | null {
  const tokens = (raw ?? '').split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0 || tokens.some((t) => t === '*' || t === 'all')) return null; // sem restrição
  const list = new BlockList();
  for (const t of tokens.flatMap((t) => (t === 'private_ranges' || t === 'private' ? PRIVATE_RANGES : [t]))) {
    const [addr, bits] = t.split('/') as [string, string | undefined];
    const family = isIP(addr);
    if (!family) throw new Error(`${label}: "${t}" não é um IP ou faixa válida`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
  }
  return list;
}
const allowList = buildAllowList(process.env.PANEL_ALLOWED_NETWORKS);
export const panelRestricted = allowList !== null;

/** O IP pode usar o painel (login, API interna, tempo real dos atendentes)? */
export function isPanelAllowed(ip: string | undefined): boolean {
  return ipInList(allowList, ip);
}

/** O IP está na lista? (lista nula = sem restrição). Aceita IPv4 escrito como IPv6 (::ffff:1.2.3.4). */
export function ipInList(allowList: BlockList | null, ip: string | undefined): boolean {
  if (!allowList) return true;
  if (!ip) return false;
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  const addr = v4 ?? ip.split('%')[0]!;
  const family = isIP(addr);
  return family !== 0 && allowList.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

export const PANEL_DENIED = 'Acesso permitido apenas pela rede da empresa ou pela VPN.';
