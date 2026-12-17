import { BadRequestException } from '@nestjs/common';

/** Validação de CPF e CNPJ pelos dígitos verificadores. */

export function validCpf(raw: string) {
  const c = raw.replace(/\D/g, '');
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  const dv = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(c[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(c[9]) && dv(10) === Number(c[10]);
}

export function validCnpj(raw: string) {
  const c = raw.replace(/\D/g, '');
  if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const dv = (len: number) => {
    const weights = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = weights.reduce((s, w, i) => s + w * Number(c[i]), 0);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(12) === Number(c[12]) && dv(13) === Number(c[13]);
}

/** CPF (11) ou CNPJ (14) válido, só dígitos; null se vazio. Lança erro se inválido. */
export function cleanDocument(raw: string | null | undefined): string | null {
  const d = (raw ?? '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 11 ? validCpf(d) : d.length === 14 ? validCnpj(d) : false) return d;
  throw new BadRequestException('Documento inválido: informe um CPF ou CNPJ válido');
}

/** 123.456.789-09 / 12.345.678/0001-95 */
export function formatDocument(d: string | null): string | null {
  if (!d) return null;
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return d;
}

/** Atendente vê só o fim do documento (o suficiente para conferir com o cliente). */
export function maskDocument(d: string | null): string | null {
  if (!d) return null;
  return d.length === 11 ? `•••.•••.${d.slice(6, 9)}-${d.slice(9)}` : `••.•••.•••/${d.slice(8, 12)}-${d.slice(12)}`;
}

