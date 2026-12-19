'use client';

/**
 * Constantes de apresentação usadas por mais de uma tela do atendimento (cores de situação, rótulos de sentimento e urgência etc.).
 */

export const STATUS_COLOR = { bot: 'purple', queued: 'yellow', open: 'green', closed: 'gray' } as const;

export const REWRITE_MODES = [
  { id: 'corrigir', label: 'Corrigir', hint: 'ortografia, acentos e pontuação' },
  { id: 'cordial', label: 'Mais cordial', hint: 'mais gentil e acolhedor' },
  { id: 'formal', label: 'Mais formal', hint: 'tom profissional' },
  { id: 'curto', label: 'Mais curto', hint: 'direto ao ponto' },
  { id: 'claro', label: 'Mais claro', hint: 'fácil de entender' },
];

export const SENTIMENT: Record<string, { label: string; color: 'green' | 'gray' | 'red' }> = {
  positivo: { label: '🙂 Positivo', color: 'green' }, neutro: { label: '😐 Neutro', color: 'gray' }, negativo: { label: '🙁 Negativo', color: 'red' },
};

export const URGENCY: Record<string, { label: string; color: 'gray' | 'yellow' | 'red' }> = {
  baixa: { label: 'Urgência baixa', color: 'gray' }, media: { label: 'Urgência média', color: 'yellow' }, alta: { label: 'Urgência alta', color: 'red' },
};
