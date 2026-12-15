import { isIP } from 'node:net';

/** Converte um IPv6 (qualquer grafia: "::", IPv4 embutido, zona %eth0) em 16 bytes. null se inválido. */
export function ipv6Bytes(address: string): number[] | null {
  let a = address.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (isIP(a) !== 6) return null;
  // IPv4 no final (ex.: ::ffff:127.0.0.1) vira dois grupos hexadecimais.
  const v4 = a.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [b1, b2, b3, b4] = v4.slice(1).map(Number) as [number, number, number, number];
    a = a.slice(0, v4.index) + ((b1 << 8) | b2).toString(16) + ':' + ((b3 << 8) | b4).toString(16);
  }
  const [head, tail] = a.includes('::') ? a.split('::') : [a, undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => { const n = parseInt(g || '0', 16); return [n >> 8, n & 255]; });
}

/** IPv4 embutido em formatos IPv6 que levam a um endereço IPv4: mapeado, compatível, 6to4, NAT64. */
export function embeddedIpv4(bytes: number[]): string | null {
  const zero = (from: number, to: number) => bytes.slice(from, to).every((b) => b === 0);
  const quad = (i: number) => bytes.slice(i, i + 4).join('.');
  if (zero(0, 10) && ((bytes[10] === 0xff && bytes[11] === 0xff) || (bytes[10] === 0 && bytes[11] === 0))) return quad(12); // ::ffff:a.b.c.d e ::a.b.c.d
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return quad(2); // 6to4 2002:AABB:CCDD::
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return quad(12); // NAT64 64:ff9b::/96 e 64:ff9b:1::/48
  return null;
}

/**
 * Chave usada para limitar tentativas por cliente. Em IPv6 cada casa ou servidor recebe uma faixa /64
 * inteira (18 quintilhões de endereços), então contar por endereço deixaria o atacante trocar de IP
 * a cada tentativa. Por isso IPv6 é contado pela faixa /64.
 */
export function clientKey(ip?: string | null): string {
  if (!ip) return 'desconhecido';
  const bytes = ipv6Bytes(ip);
  if (!bytes) return ip;
  const v4 = embeddedIpv4(bytes);
  if (v4 && bytes[0] === 0 && bytes[1] === 0) return v4; // ::ffff:1.2.3.4 é o mesmo cliente que 1.2.3.4
  const hex = (i: number) => ((bytes[i]! << 8) | bytes[i + 1]!).toString(16);
  return `${hex(0)}:${hex(2)}:${hex(4)}:${hex(6)}::/64`;
}
