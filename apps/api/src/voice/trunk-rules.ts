/**
 * O que um tronco de operadora pode apontar. O IP do tronco entra na lista de quem pode falar SIP com o PABX
 * inteiro, então um endereço errado (ou de outra empresa) afeta a instalação toda.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const family = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');
const parse = (value: string) => {
  const [ip = '', bits] = value.trim().split('/');
  return { ip, fam: family(ip) as 'ipv4' | 'ipv6', bits: bits === undefined ? (isIP(ip) === 6 ? 128 : 32) : Number(bits) };
};
const list = (ranges: string[]) => {
  const out = new BlockList();
  for (const r of ranges) { const p = parse(r); out.addSubnet(p.ip, p.bits, p.fam); }
  return out;
};

/** A própria máquina, "qualquer endereço", link-local e multicast nunca são uma operadora. */
const FORBIDDEN = list(['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4', '::/128', '::1/128', 'fe80::/10', 'ff00::/8']);
/** Redes locais: servem para um gateway/ATA na mesma rede, mas não em instalação compartilhada. */
const PRIVATE = list(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7']);

export const isForbiddenAddress = (value: string) => { const p = parse(value); return FORBIDDEN.check(p.ip, p.fam); };
export const isPrivateAddress = (value: string) => { const p = parse(value); return PRIVATE.check(p.ip, p.fam); };

/** Faixa larga demais abriria o PABX para muita gente: no mínimo /24 (IPv4) ou /48 (IPv6). */
export const tooBroad = (value: string) => { const p = parse(value); return p.bits < (p.fam === 'ipv6' ? 48 : 24) || p.ip === '0.0.0.0'; };

/**
 * Rede de onde telefones de mesa podem registrar (definida por quem administra o servidor). Rede local pode ser
 * ampla (a partir de /8); endereço público, só /24 ou menor. "Qualquer um" nunca.
 */
export const deviceNetAllowed = (value: string) => {
  const p = parse(value);
  if (!isIP(p.ip) || !Number.isInteger(p.bits) || p.bits > (p.fam === 'ipv6' ? 128 : 32) || isForbiddenAddress(value)) return false;
  return isPrivateAddress(value) ? p.bits >= (p.fam === 'ipv6' ? 16 : 8) : !tooBroad(value);
};

/** Duas faixas (ou IPs) têm algum endereço em comum? */
export function overlaps(a: string, b: string): boolean {
  const [x, y] = [parse(a), parse(b)];
  if (x.fam !== y.fam || !isIP(x.ip) || !isIP(y.ip)) return false;
  const [wide, narrow] = x.bits <= y.bits ? [x, y] : [y, x];
  const net = new BlockList();
  net.addSubnet(wide.ip, wide.bits, wide.fam);
  return net.check(narrow.ip, narrow.fam);
}

/** Endereços IP de um host (o próprio IP, se já for um). Falha de DNS = nenhum (o tronco fica sem entrada até resolver). */
export async function resolveHost(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  try {
    return [...new Set((await lookup(host, { all: true })).map((a) => a.address))];
  } catch {
    return [];
  }
}

export interface TrunkAddresses { host?: string; allowedIps?: string[] }

/**
 * Confere o tronco que uma empresa quer salvar. `authorized` são hosts/IPs que o administrador do SERVIDOR liberou
 * (rede local numa instalação compartilhada, ou a mesma operadora usada por duas empresas).
 * Devolve a mensagem do problema, ou null.
 */
export async function trunkProblem(mine: TrunkAddresses, others: TrunkAddresses[], shared: boolean, authorized: string[], resolve = resolveHost): Promise<string | null> {
  const allow = new Set(authorized.map((a) => a.toLowerCase()));
  const host = mine.host?.trim().toLowerCase() ?? '';
  const addresses = async (t: TrunkAddresses) => [...(t.host ? await resolve(t.host) : []), ...(t.allowedIps ?? [])];
  const checked = allow.has(host) ? (mine.allowedIps ?? []) : await addresses(mine);
  const ips = checked.filter((ip) => !allow.has(ip.toLowerCase()));
  if (ips.some(isForbiddenAddress)) return 'A operadora não pode apontar para o próprio servidor nem para endereços reservados';
  if (shared && ips.some(isPrivateAddress)) {
    return 'Nesta instalação há mais de uma empresa: endereço de rede local precisa ser liberado pelo administrador do servidor (VOIP_TRUNK_ALLOW)';
  }
  const taken = 'Essa operadora (endereço) já está em uso por outra empresa neste servidor. Fale com o administrador do servidor';
  for (const other of others) {
    if (host && !allow.has(host) && other.host?.trim().toLowerCase() === host) return taken;
    const theirs = await addresses(other);
    if (ips.some((a) => theirs.some((b) => overlaps(a, b)))) return taken;
  }
  return null;
}
