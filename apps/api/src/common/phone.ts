/** Telefones: só dígitos e uma chave de comparação que ignora +55, zero do DDD e o 9 extra do celular. */

export function digitsOnly(v: string | null | undefined): string {
  return (v ?? '').replace(/\D/g, '');
}

/**
 * Formato guardado: com DDI. Números brasileiros com 10 ou 11 dígitos (DDD + número) ganham o 55;
 * "0" + DDD (discagem nacional) perde o zero.
 */
export function normalizePhone(v: string | null | undefined): string | null {
  let d = digitsOnly(v);
  if (!d) return null;
  if (d.length >= 11 && d.length <= 12 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  return d.length >= 10 && d.length <= 15 ? d : null;
}

/**
 * O mesmo celular brasileiro com e sem o nono dígito, começando pelo informado. O WhatsApp identifica números antigos
 * sem o 9, então quem recebe de "55 11 9888-7777" pode ter enviado para "55 11 99888-7777". Espera o número com DDI.
 */
export function whatsappVariants(d: string): string[] {
  if (/^55\d{2}9\d{8}$/.test(d)) return [d, d.slice(0, 4) + d.slice(5)];
  if (/^55\d{2}[6-9]\d{7}$/.test(d)) return [d, `${d.slice(0, 4)}9${d.slice(4)}`];
  return [d];
}

/**
 * Chave de comparação: no Brasil, DDD + últimos 8 dígitos (o WhatsApp às vezes entrega o celular sem o 9).
 * Outros países: o número inteiro.
 */
export function phoneKey(v: string | null | undefined): string | null {
  const d = normalizePhone(v);
  if (!d) return null;
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) return `55${d.slice(2, 4)}${d.slice(-8)}`;
  return d;
}
