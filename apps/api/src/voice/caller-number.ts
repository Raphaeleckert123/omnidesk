import type { TrunkSettings } from '../entities/channel.entity.js';

/**
 * Número que o cliente vê quando a empresa liga (número de saída).
 * A linha tem a lista de números que a operadora entregou e um deles é o padrão; o administrador pode dar um número
 * a cada ramal (o mesmo número pode servir a vários).
 */
export interface LineNumber { number: string; label?: string }

/** Números da linha, sem repetição. O padrão vem primeiro. */
export function lineNumbers(t?: TrunkSettings): LineNumber[] {
  const out = new Map<string, LineNumber>();
  for (const n of t?.fromNumbers ?? []) if (n?.number) out.set(n.number, { number: n.number, ...(n.label ? { label: n.label } : {}) });
  if (t?.fromNumber && !out.has(t.fromNumber)) out.set(t.fromNumber, { number: t.fromNumber });
  const first = t?.fromNumber && out.get(t.fromNumber);
  return first ? [first, ...[...out.values()].filter((n) => n !== first)] : [...out.values()];
}

/** Número a mostrar: o do ramal, se ainda for desta linha; senão, o padrão da linha ('' = nenhum configurado). */
export function pickNumber(t: TrunkSettings | undefined, own?: string | null): string {
  if (own && lineNumbers(t).some((n) => n.number === own)) return own;
  return t?.fromNumber ?? '';
}

/** O que fica no histórico como origem da ligação. */
export const shownFrom = (t: TrunkSettings | undefined, number: string, lineName: string) => (number || t?.username || lineName).slice(0, 30);

/** A linha manda o número no campo "From" (o usuário da conta deixa de ir ali)? */
export const numberInFrom = (t?: TrunkSettings) => t?.callerIdMode === 'from' && lineNumbers(t).length > 0;

/**
 * Como o número vai para a operadora na hora de discar:
 * - pai (padrão): o "From" continua sendo a conta da operadora e o número vai no cabeçalho P-Asserted-Identity (RFC 3325);
 * - from: o número vai no próprio "From", para as operadoras que só olham para ele.
 * Linha sem número configurado disca exatamente como antes.
 */
export function callerIdParts(t: TrunkSettings | undefined, number: string): { callerId?: string; variables?: Record<string, string> } {
  if (!t || !lineNumbers(t).length) return {};
  if (numberInFrom(t)) return number || t.username ? { callerId: number || t.username } : {};
  return number ? { callerId: number, variables: { 'PJSIP_HEADER(add,P-Asserted-Identity)': `<sip:${number}@${t.host}>` } } : {};
}
