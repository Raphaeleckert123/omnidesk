import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { safeFetch } from '../common/safe-fetch.js';
import { CLAUDE_FALLBACK_MODELS, PROVIDERS, type AiProviderId } from './ai-config.js';

export type AiErrorCode = 'not_configured' | 'paused' | 'budget' | 'refused' | 'invalid_output' | 'provider_error';

export class AiError extends Error {
  constructor(public readonly code: AiErrorCode, message: string) { super(message); }
}

export interface ProviderConfig {
  provider: AiProviderId;
  model: string;
  apiKey: string | null;
  baseUrl: string | null;
}

export interface GenerateRequest<S extends z.ZodType> {
  system: string;
  prompt: string;
  schema: S;
  /** Nome do formato de saída (só letras, números e _). */
  schemaName: string;
  maxTokens: number;
  /** Profundidade de raciocínio (só Claude). */
  effort: 'low' | 'medium' | 'high';
  timeoutMs: number;
}

export interface GenerateResult<T> { data: T; inputTokens: number; outputTokens: number }

/** Gera uma resposta estruturada (validada pelo schema) no provedor configurado. */
export async function generate<S extends z.ZodType>(cfg: ProviderConfig, req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
  // AI_TIMEOUT_MS permite esperar mais por modelos lentos (ex.: modelo local rodando em CPU).
  const custom = Number(process.env.AI_TIMEOUT_MS);
  const r = custom > 0 ? { ...req, timeoutMs: Math.min(custom, 280_000) } : req;
  return PROVIDERS[cfg.provider].kind === 'anthropic' ? claude(cfg, r) : openaiCompatible(cfg, r);
}

// ---------------------------------------------------------------------------------------------------------------
// Claude (SDK oficial da Anthropic)
// ---------------------------------------------------------------------------------------------------------------

async function claude<S extends z.ZodType>(cfg: ProviderConfig, req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
  // Sem chave da empresa, o SDK usa a credencial do servidor (ANTHROPIC_API_KEY). ANTHROPIC_BASE_URL é lido do ambiente.
  const client = new Anthropic({ ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}), timeout: req.timeoutMs, maxRetries: 1 });
  const fallback = CLAUDE_FALLBACK_MODELS.has(cfg.model);
  try {
    const res = await client.beta.messages.parse({
      model: cfg.model,
      max_tokens: req.maxTokens,
      system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: req.prompt }],
      output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
      // Se o modelo recusar por política de segurança, o servidor tenta outro modelo na mesma chamada.
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    });
    const u = res.usage;
    const inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    if (res.stop_reason === 'refusal') throw new AiError('refused', 'A IA recusou responder a esta conversa');
    if (res.stop_reason === 'max_tokens') throw new AiError('invalid_output', 'A resposta da IA foi cortada (limite de tamanho)');
    if (res.parsed_output == null) throw new AiError('invalid_output', 'A IA devolveu uma resposta fora do formato');
    return { data: res.parsed_output as z.infer<S>, inputTokens, outputTokens: u.output_tokens ?? 0 };
  } catch (err) {
    if (err instanceof AiError) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new AiError('provider_error', 'Chave da API do Claude inválida');
    if (err instanceof Anthropic.PermissionDeniedError) throw new AiError('provider_error', 'A chave não tem permissão para este modelo');
    if (err instanceof Anthropic.NotFoundError) throw new AiError('provider_error', `Modelo não encontrado: ${cfg.model}`);
    if (err instanceof Anthropic.RateLimitError) throw new AiError('provider_error', 'Limite de uso da API do Claude atingido, tente em instantes');
    if (err instanceof Anthropic.APIError) throw new AiError('provider_error', `Erro da API do Claude (${err.status ?? 'sem conexão'})`);
    throw new AiError('provider_error', `Falha ao chamar o Claude: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Compatível com OpenAI: ChatGPT, Gemini, Groq, DeepSeek, Mistral, OpenRouter e modelos locais
// ---------------------------------------------------------------------------------------------------------------

export function baseUrlOf(cfg: ProviderConfig): string {
  const url = PROVIDERS[cfg.provider].baseUrl ?? cfg.baseUrl;
  if (!url) throw new AiError('not_configured', 'Informe o endereço da API do modelo');
  return url.replace(/\/+$/, '');
}

/** Extrai o primeiro objeto JSON do texto (modelos locais às vezes cercam o JSON com ``` ou comentários). */
function extractJson(text: string): unknown {
  const cleaned = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(cleaned); } catch { /* tenta achar o objeto */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* inválido */ }
  }
  return undefined;
}

async function openaiCompatible<S extends z.ZodType>(cfg: ProviderConfig, req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
  const url = `${baseUrlOf(cfg)}/chat/completions`;
  const jsonSchema = z.toJSONSchema(req.schema, { target: 'draft-7' });
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  // Endereços internos (modelo local) só passam se o dono do servidor liberou o host em AI_ALLOWED_PRIVATE_HOSTS.
  // Planos grátis e horários de pico devolvem 429/503 por alguns segundos: tenta de novo antes de desistir.
  const call = async (body: unknown) => {
    for (let attempt = 0; ; attempt++) {
      const r = await safeFetch(url, {
        method: 'POST', headers, body: JSON.stringify(body), timeoutMs: req.timeoutMs, maxBytes: 2_000_000, allowEnv: 'AI_ALLOWED_PRIVATE_HOSTS',
      });
      if (![429, 500, 502, 503, 504].includes(r.status) || attempt >= 2) return r;
      await new Promise((ok) => setTimeout(ok, 1000 * (attempt + 1)));
    }
  };

  const base = { model: cfg.model, max_tokens: req.maxTokens };
  let res;
  try {
    // 1ª tentativa: saída estruturada com JSON Schema.
    res = await call({
      ...base,
      messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }],
      response_format: { type: 'json_schema', json_schema: { name: req.schemaName, strict: true, schema: jsonSchema } },
    });
    // Provedor/modelo sem suporte a JSON Schema: pede o JSON no texto e valida aqui.
    if (res.status === 400 || res.status === 422) {
      res = await call({
        ...base,
        messages: [
          { role: 'system', content: `${req.system}\n\nResponda somente com um objeto JSON válido que siga este JSON Schema, sem texto antes ou depois:\n${JSON.stringify(jsonSchema)}` },
          { role: 'user', content: req.prompt },
        ],
      });
    }
  } catch (err) {
    throw new AiError('provider_error', `Falha ao chamar o modelo: ${(err as Error).message}`);
  }

  if (res.status === 401 || res.status === 403) throw new AiError('provider_error', 'Chave da API recusada pelo provedor');
  if (res.status === 404) throw new AiError('provider_error', `Modelo ou endereço não encontrado (${cfg.model})`);
  if (res.status === 429) throw new AiError('provider_error', 'Limite de uso do provedor atingido, tente em instantes');
  if (!res.ok) throw new AiError('provider_error', `Erro do provedor de IA (HTTP ${res.status})`);

  const body = res.body as {
    choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = body?.choices?.[0];
  if (choice?.message?.refusal) throw new AiError('refused', 'A IA recusou responder a esta conversa');
  if (choice?.finish_reason === 'length') throw new AiError('invalid_output', 'A resposta da IA foi cortada (limite de tamanho)');
  const parsed = req.schema.safeParse(extractJson(choice?.message?.content ?? ''));
  if (!parsed.success) throw new AiError('invalid_output', 'A IA devolveu uma resposta fora do formato');
  return { data: parsed.data, inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 };
}
