import { validCnpj, validCpf } from '../common/documents.js';
import type { AiSettings } from '../entities/tenant.entity.js';

/**
 * Provedores de IA suportados.
 * - anthropic: Claude, pelo SDK oficial da Anthropic.
 * - os demais falam o formato "chat completions" compatível com OpenAI, oferecido pela própria OpenAI (ChatGPT),
 *   pelo Google (Gemini), Groq, DeepSeek, Mistral, OpenRouter e por servidores locais (Ollama, LM Studio, vLLM...).
 */
export type AiProviderId = 'anthropic' | 'openai' | 'gemini' | 'groq' | 'deepseek' | 'mistral' | 'openrouter' | 'local' | 'custom';

export interface ProviderInfo {
  id: AiProviderId;
  label: string;
  kind: 'anthropic' | 'openai';
  /** URL base fixa. Ausente = o administrador informa (local/custom). */
  baseUrl?: string;
  /** Modelos sugeridos (o administrador pode digitar outro). */
  models: string[];
  /** Chave obrigatória? (modelo local normalmente não usa) */
  needsKey: boolean;
  hint: string;
}

export const PROVIDERS: Record<AiProviderId, ProviderInfo> = {
  anthropic: {
    id: 'anthropic', label: 'Claude (Anthropic)', kind: 'anthropic', needsKey: true,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    hint: 'Recomendado. Chave em console.anthropic.com.',
  },
  openai: {
    id: 'openai', label: 'ChatGPT (OpenAI)', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true, models: [],
    hint: 'Informe o nome do modelo conforme a documentação da OpenAI.',
  },
  gemini: {
    id: 'gemini', label: 'Gemini (Google)', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, models: [],
    hint: 'Usa o endpoint compatível com OpenAI do Google AI Studio.',
  },
  groq: { id: 'groq', label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, models: [], hint: '' },
  deepseek: { id: 'deepseek', label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true, models: [], hint: '' },
  mistral: { id: 'mistral', label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true, models: [], hint: '' },
  openrouter: {
    id: 'openrouter', label: 'OpenRouter (vários modelos)', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, models: [],
    hint: 'Dá acesso a modelos de vários fornecedores com uma chave só.',
  },
  local: {
    id: 'local', label: 'Modelo local (Ollama, LM Studio, vLLM...)', kind: 'openai', needsKey: false, models: [],
    hint: 'Os dados não saem da sua rede. O endereço precisa estar liberado em AI_ALLOWED_PRIVATE_HOSTS no servidor.',
  },
  custom: {
    id: 'custom', label: 'Outra API compatível com OpenAI', kind: 'openai', needsKey: true, models: [],
    hint: 'Qualquer serviço que siga o formato /chat/completions da OpenAI.',
  },
};

export const DEFAULT_AI: AiSettings = {
  enabled: false,
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  baseUrl: null,
  assistantName: 'Assistente virtual',
  instructions: '',
  autoClassify: true,
  autoSummary: true,
  maskSensitive: true,
  monthlyTokenLimit: 0,
  autoReview: false,
  reviewVisibleToAgent: true,
  reviewGuidelines: '',
  apiKeyEnc: null,
};

export function aiSettingsOf(raw: Partial<AiSettings> | undefined): AiSettings {
  return { ...DEFAULT_AI, ...(raw ?? {}) };
}

/** Modelos Claude com fallback do lado do servidor (se o modelo recusar, outro modelo continua a resposta). */
export const CLAUDE_FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

// ---------- Privacidade ----------

function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Troca CPF, CNPJ e números de cartão por marcadores antes de enviar texto a um provedor de IA. */
export function maskSensitive(text: string): string {
  return text
    // Com pontuação, sempre oculta; só números, oculta quando os dígitos verificadores batem
    // (evita esconder códigos de barras, protocolos e outros números longos).
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, (m) => (/\D/.test(m) || validCnpj(m) ? '[CNPJ]' : m))
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, (m) => (/\D/.test(m) || validCpf(m) ? '[CPF]' : m))
    .replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[CARTÃO]' : m));
}

/** Minúsculas e sem acentos: "Não" e "nao" viram a mesma palavra na busca. */
export function normalizeSearch(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
