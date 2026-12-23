import type { OutboundSettings } from '../entities/channel.entity.js';

/**
 * Regras das ligações de saída. Pensadas contra fraude de tarifação (o golpe mais caro em PABX): por padrão só
 * Brasil, nunca 0500/0900 nem números curtos, e o resto do controle (limites por hora/dia/simultâneas) fica no
 * VoiceService.
 */

/** DDDs em uso no Brasil (Anatel). */
export const DDD_CODES = [
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38, 41, 42, 43, 44, 45, 46, 47, 48, 49,
  51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69, 71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 92, 93, 94, 95, 96, 97, 98, 99,
].map(String);
const DDD = new Set(DDD_CODES);

export const OUTBOUND_DEFAULTS = {
  enabled: false, mobile: true, landline: true, tollFree: true, international: false, countryCodes: [] as string[],
  blockedPrefixes: [] as string[], maxPerAgentHour: 60, maxConcurrent: 10, maxPerDay: 2000,
  maxMinutesPerCall: 180, maxMinutesPerDay: 10000, // 0 = sem limite
  manualDial: 'supervisors' as NonNullable<OutboundSettings['manualDial']>, dialFormat: 'ddd' as NonNullable<OutboundSettings['dialFormat']>, csp: '', localDdd: '', onlyBusinessHours: false,
};

export type OutboundRules = typeof OUTBOUND_DEFAULTS & Omit<OutboundSettings, keyof typeof OUTBOUND_DEFAULTS> & {
  manualDial: NonNullable<OutboundSettings['manualDial']>; dialFormat: NonNullable<OutboundSettings['dialFormat']>;
};

export function outboundRules(s?: OutboundSettings): OutboundRules {
  const r = { ...OUTBOUND_DEFAULTS } as OutboundRules;
  for (const [k, v] of Object.entries(s ?? {})) if (v !== undefined && v !== null) (r as Record<string, unknown>)[k] = v;
  return r;
}

export type NumberKind = 'mobile' | 'landline' | 'tollfree' | 'international';

export interface ParsedNumber {
  /** +5551999998888 (ou +<DDI>... internacional). */
  e164: string;
  /** Brasil: DDD + número, ou 0800/0300 + número. Internacional: DDI + número. */
  national: string;
  kind: NumberKind;
  country: string;
}

export class NumberError extends Error {}

/** O que a linha sabe completar sozinha num número digitado pela metade. */
export interface Dialing { countryCodes?: string[]; localDdd?: string; csp?: string }

/** Interpreta um número digitado do jeito que as pessoas digitam no Brasil. Lança NumberError com a explicação. */
export function parseNumber(input: string, dialing: Dialing = {}): ParsedNumber {
  const { countryCodes = [], localDdd = '', csp = '' } = dialing;
  // Número copiado de conversa ou documento costuma vir com marcas invisíveis e traços "tipográficos".
  const raw = (input ?? '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/[\u2010-\u2015\u2212]/g, '-').trim();
  if (!/^[\d\s()+.-]{3,30}$/.test(raw)) throw new NumberError('Número inválido');
  let plus = raw.startsWith('+');
  let d = raw.replace(/\D/g, '');
  if (!plus && d.startsWith('00')) {
    // "00" é o "+" discado no telefone: 00 + DDI + número. Quem põe a operadora no meio (00 15 351...) também é entendido.
    plus = true;
    d = d.slice(2);
    const known = (x: string) => x.startsWith('55') ? x.length === 12 || x.length === 13
      : countryCodes.some((c) => x.startsWith(c)) && (!x.startsWith('1') || x.length === 11);
    if (csp && !known(d) && d.startsWith(csp) && known(d.slice(2))) d = d.slice(2);
  }
  if (plus) {
    if (d.startsWith('55')) d = d.slice(2);
    else return international(d, countryCodes);
  } else if (d.startsWith('55') && (d.length === 12 || d.length === 13)) {
    d = d.slice(2);
  } else if (/^0[3589]00\d{7}$/.test(d)) {
    // 0800, 0300, 0500, 0900: mantém como está.
  } else if (d.startsWith('0')) {
    if (d.length === 11 || d.length === 12) d = d.slice(1); // 0 + DDD + número
    else if (d.length === 13 || d.length === 14) d = d.slice(3); // 0 + operadora (CSP) + DDD + número
  }
  // "0" para pegar linha, costume de PABX, na frente de um número local (nenhum DDD começa com 0).
  if (localDdd && /^0(9\d{8}|[2-5]\d{7})$/.test(d)) d = d.slice(1);
  // Só o número, sem DDD (celular de 9 dígitos ou fixo de 8): vale o DDD local da linha.
  if (localDdd && /^(9\d{8}|[2-5]\d{7})$/.test(d)) d = localDdd + d;

  const special = /^0([3589])00\d{7}$/.exec(d);
  if (special) {
    if (special[1] === '5' || special[1] === '9') throw new NumberError('Números 0500 e 0900 (serviços pagos e doações) são bloqueados');
    return { e164: `+55${d.slice(1)}`, national: d, kind: 'tollfree', country: '55' };
  }
  if (!/^\d{10,11}$/.test(d)) throw new NumberError(d.length < 10 ? 'Número incompleto: inclua o DDD' : 'Número inválido');
  const ddd = d.slice(0, 2);
  if (!DDD.has(ddd)) throw new NumberError(`DDD ${ddd} não existe`);
  const local = d.slice(2);
  const kind: NumberKind | null = /^9\d{8}$/.test(local) ? 'mobile' : /^[2-5]\d{7}$/.test(local) ? 'landline' : null;
  if (!kind) throw new NumberError('Número inválido para o Brasil (celular: 9 dígitos começando com 9; fixo: 8 dígitos)');
  return { e164: `+55${d}`, national: d, kind, country: '55' };
}

function international(d: string, countryCodes: string[]): ParsedNumber {
  if (d.length < 7 || d.length > 15) throw new NumberError('Número internacional inválido');
  // EUA e Canadá têm tamanho fixo: um dígito a mais ou a menos ligaria para o número errado.
  if (d.startsWith('1') && d.length !== 11) throw new NumberError('Número inválido para EUA e Canadá: +1 e mais 10 dígitos');
  const cc = countryCodes.find((c) => d.startsWith(c)) ?? d.slice(0, 1);
  return { e164: `+${d}`, national: d, kind: 'international', country: cc };
}

/** Confere as regras do canal. Devolve o motivo do bloqueio, ou null se pode ligar. */
export function checkAllowed(n: ParsedNumber, r: OutboundRules): string | null {
  if (n.kind === 'international') {
    if (!r.international) return 'Ligações internacionais estão bloqueadas neste canal';
    if (!r.countryCodes.length) return 'Nenhum país liberado: o administrador precisa listar os DDIs permitidos neste canal';
    if (!r.countryCodes.some((c) => n.national.startsWith(c))) return 'Este país não está liberado para ligações';
  }
  if (n.kind === 'mobile' && !r.mobile) return 'Ligações para celular estão bloqueadas neste canal';
  if (n.kind === 'landline' && !r.landline) return 'Ligações para fixo estão bloqueadas neste canal';
  if (n.kind === 'tollfree' && !r.tollFree) return 'Ligações para 0800/0300 estão bloqueadas neste canal';
  const blocked = r.blockedPrefixes.find((p) => n.national.startsWith(p));
  if (blocked) return `Prefixo ${blocked} bloqueado pelo administrador`;
  return null;
}

/**
 * Número no formato que a operadora espera. O código da operadora de longa distância (CSP), quando configurado, entra
 * sozinho nas ligações para outro DDD e para fora do país; sem DDD local não dá para saber o que é local, e ele entra
 * em todas as nacionais.
 */
export function dialString(n: ParsedNumber, r: OutboundRules): string {
  if (n.kind === 'international') return r.dialFormat === 'e164' ? n.e164 : `00${r.csp}${n.national}`;
  if (r.dialFormat === 'e164') return n.e164;
  if (n.kind === 'tollfree') return n.national;
  if (r.csp && !isLocal(n, r.localDdd)) return `0${r.csp}${n.national}`;
  return r.dialFormat === 'zero_ddd' ? `0${n.national}` : n.national;
}

/** Celular ou fixo do mesmo DDD da linha. */
const isLocal = (n: ParsedNumber, localDdd?: string) => !!localDdd && (n.kind === 'mobile' || n.kind === 'landline') && n.national.startsWith(localDdd);

/** Formas em que o mesmo número pode estar guardado num contato (para achar o contato de voz existente). */
export function numberVariants(n: ParsedNumber, localDdd?: string): string[] {
  if (n.kind === 'international') return [n.e164, n.national, `00${n.national}`];
  // Operadora que identifica ligação local sem o DDD: o contato pode estar guardado só com o número.
  return [n.e164, n.e164.slice(1), n.national, `0${n.national}`, ...(isLocal(n, localDdd) ? [n.national.slice(2)] : [])];
}

/** Motivo legível do fim de uma ligação que não foi atendida (código Q.850 do Asterisk). */
/**
 * Causas em que o defeito é da operadora, não do número discado (SIP 502, 503, 500, 504...): vale tentar outra linha.
 * Ocupado, não atendeu, recusou e número inexistente ficam de fora.
 */
export const OPERATOR_FAILURES: ReadonlySet<number> = new Set([27, 34, 38, 41, 42, 102]);

export function failureText(cause: number, txt: string): string {
  switch (cause) {
    case 17: return 'ocupado';
    case 18: case 19: return 'não atendeu';
    case 21: return 'recusada';
    case 1: case 3: case 22: case 28: return 'número inexistente';
    case 27: case 34: case 38: case 41: case 42: case 102: return 'operadora indisponível';
    default: return txt ? txt.toLowerCase() : 'não completada';
  }
}

/** Explica, para o administrador, por que uma ligação de saída não completou (código Q.850 informado pelo Asterisk). */
export function failureHint(cause: number): string | null {
  switch (cause) {
    case 1: return 'a operadora diz que o número não existe (confira o DDD e o formato de discagem da linha)';
    case 3: return 'a operadora não tem rota para esse número (confira o formato de discagem da linha)';
    case 21: return 'recusada pelo número chamado ou pela operadora (usuário e senha, número de origem, saldo ou permissão do plano)';
    case 22: return 'o número mudou';
    case 27: return 'destino fora de serviço';
    case 28: return 'a operadora não aceitou o formato do número (ajuste o formato de discagem da linha)';
    case 29: return 'a operadora não permite esse recurso no plano';
    case 34: case 42: return 'sem canal livre na operadora (congestionamento ou limite de chamadas do plano)';
    case 38: case 41: return 'falha temporária na rede da operadora';
    case 58: case 88: return 'a operadora não aceitou o formato do áudio';
    case 102: return 'a operadora não respondeu a tempo';
    case 127: return 'a operadora devolveu um erro sem explicação';
    default: return null;
  }
}

/** Resultados normais de uma ligação (ocupado, não atendeu, desligou): não indicam problema na linha. */
export const NORMAL_CAUSES: readonly number[] = [0, 16, 17, 18, 19, 31];
