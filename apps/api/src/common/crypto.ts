import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { ValueTransformer } from 'typeorm';
import { config } from '../config.js';

/** Criptografa texto com AES-256-GCM. Formato: v1.<iv>.<tag>.<dados> (base64url). */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), data.toString('base64url')].join('.');
}

export function decrypt(payload: string): string {
  const [version, iv, tag, data] = payload.split('.');
  if (version !== 'v1') throw new Error('Formato de dado criptografado desconhecido');
  const decipher = createDecipheriv('aes-256-gcm', config.encryptionKey, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// =============================================================================================
// Criptografia do conteúdo dos atendimentos (mensagens, prévias, análises da IA, estado do robô,
// anexos). Usa chaves DERIVADAS da DATA_ENCRYPTION_KEY (HKDF), uma para cada finalidade, para que
// a mesma chave nunca seja usada em dois contextos. Dados gravados antes desta camada continuam
// legíveis (sem o prefixo, são devolvidos como estão) e são convertidos pela migração.
// =============================================================================================

const derive = (info: string) => Buffer.from(hkdfSync('sha256', config.encryptionKey, Buffer.alloc(0), info, 32));
const DATA_KEY = derive('omnidesk:conteudo:v1');
const FILE_KEY = derive('omnidesk:arquivos:v1');
const INDEX_KEY = derive('omnidesk:indice:v1');
const TEXT_PREFIX = 'enc1:';

/**
 * Índice cego: permite achar um dado cifrado (ex.: CPF) pela igualdade sem guardá-lo em claro. HMAC com chave
 * própria: sem a chave mestra, o banco vazado não permite testar CPFs.
 */
export function blindIndex(kind: string, value: string): string {
  return createHmac('sha256', INDEX_KEY).update(`${kind}:${value}`).digest('hex');
}
/**
 * Valor de aparência real, estável nesta instalação e impossível de descobrir sem a chave mestra (HMAC de uma via).
 * Usado em material de isca: não é segredo de verdade e nunca coincide com um segredo real.
 */
export function decoySecret(label: string, length = 32): string {
  let out = '';
  for (let i = 0; out.length < length; i++) out += createHmac('sha256', INDEX_KEY).update(`isca:${label}:${i}`).digest('base64url');
  return out.slice(0, length);
}
const FILE_MAGIC = Buffer.from('OMNIENC1');

export const isSealed = (v: unknown): v is string => typeof v === 'string' && v.startsWith(TEXT_PREFIX);

/** Texto → "enc1:<iv><tag><dados>" (base64url). */
export function sealText(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', DATA_KEY, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return TEXT_PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
}

/** O valor já é um texto cifrado nosso? (decifra de verdade: quem só começa com "enc1:" não conta) */
function validSealed(v: string): boolean {
  try { openTextStrict(v); return true; } catch { return false; }
}

/** Leitura tolerante: um valor corrompido (ou texto de cliente que imita o prefixo) nunca derruba a leitura da conversa. */
export function openText(v: string): string {
  if (!isSealed(v)) return v;
  try { return openTextStrict(v); } catch { return v; }
}

function openTextStrict(v: string): string {
  const raw = Buffer.from(v.slice(TEXT_PREFIX.length), 'base64url');
  const d = createDecipheriv('aes-256-gcm', DATA_KEY, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

/** Para colunas texto: grava cifrado, lê em claro. */
export const encryptedText: ValueTransformer = {
  to: (v: string | null | undefined) => (v == null || (isSealed(v) && validSealed(v)) ? v : sealText(v)),
  from: (v: string | null) => (v == null ? v : openText(v)),
};

/** Para colunas jsonb: guarda um texto cifrado dentro do jsonb; lê o objeto original. */
export const encryptedJson: ValueTransformer = {
  to: (v: unknown) => (v == null || (isSealed(v) && validSealed(v)) ? v : sealText(JSON.stringify(v))),
  from: (v: unknown) => openJson(v),
};
export function openJson<T = unknown>(v: unknown): T | null {
  if (v == null) return null;
  if (isSealed(v)) return JSON.parse(openText(v)) as T;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return v as T; } }
  return v as T;
}

/** Arquivo → "OMNIENC1" + iv + tag + dados. */
export function sealFile(plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', FILE_KEY, iv);
  const data = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([FILE_MAGIC, iv, c.getAuthTag(), data]);
}

export const isSealedFile = (head: Buffer) => head.subarray(0, 8).equals(FILE_MAGIC);

export function openFile(stored: Buffer): Buffer {
  if (stored.length < 36 || !isSealedFile(stored)) return stored; // anexo antigo, sem cifra
  const d = createDecipheriv('aes-256-gcm', FILE_KEY, stored.subarray(8, 20));
  d.setAuthTag(stored.subarray(20, 36));
  return Buffer.concat([d.update(stored.subarray(36)), d.final()]);
}
