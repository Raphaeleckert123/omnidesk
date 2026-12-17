import type { CsatSettings } from '../entities/tenant.entity.js';

export const DEFAULT_CSAT: CsatSettings = {
  enabled: false,
  question: 'Como você avalia este atendimento? Responda com uma nota de 1 (muito ruim) a 5 (excelente).',
  thanks: 'Obrigado pela avaliação! Ela nos ajuda a melhorar.',
  askComment: true,
  commentQuestion: 'Sentimos muito. Pode contar em poucas palavras o que podemos melhorar?',
  validHours: 24,
};

export const csatOf = (s: { csat?: CsatSettings } | null | undefined): CsatSettings => ({ ...DEFAULT_CSAT, ...(s?.csat ?? {}) });

/** Lê a nota: "5", "nota 4", "4 - foi ótimo", "⭐⭐⭐". Devolve null se não for uma nota. */
export function parseScore(text: string): { score: number; comment: string } | null {
  const t = text.trim();
  const stars = [...t].filter((c) => c === '⭐' || c === '★').length;
  if (stars >= 1 && stars <= 5 && t.replace(/[⭐★\s\uFE0F]/gu, '') === '') return { score: stars, comment: '' };
  const m = /^(?:nota\s*)?([1-5])(?:\s*(?:\/\s*5|de\s*5))?(?![\d.,])\s*[-–:,.!]?\s*([\s\S]*)$/iu.exec(t);
  if (!m) return null;
  return { score: Number(m[1]), comment: m[2]!.trim().slice(0, 1000) };
}
