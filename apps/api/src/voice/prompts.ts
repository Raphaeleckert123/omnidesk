import { access, copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { toTelephonyWav } from './wav.js';

/** Áudios que o administrador pode enviar para cada canal de voz. */
export const PROMPTS = {
  saudacao: 'Saudação (toca ao atender)',
  gravacao: 'Aviso de gravação (sempre toca quando a linha grava). Sem enviar, vale o aviso padrão',
  aviso: 'Aviso temporário, logo após a saudação (ex.: instabilidade na região). Remova para desligar',
  documento: 'Pedido do documento (ex.: "Digite seu CPF ou CNPJ e tecle jogo da velha")',
  menu: 'Menu da URA (ex.: "Para financeiro, tecle 1...")',
  espera: 'Espera na fila (toca em repetição enquanto o cliente aguarda)',
  fora_horario: 'Fora do horário de atendimento',
  sem_atendimento: 'Tempo de espera esgotado / ninguém disponível',
  // Posição na fila: frases completas, na mesma voz da URA (o Asterisk não traz números em português).
  posicao_1: 'Posição 1 (ex.: "Você é o próximo a ser atendido")',
  posicao_2: 'Posição 2 (ex.: "Você é o segundo da fila")',
  posicao_3: 'Posição 3',
  posicao_4: 'Posição 4',
  posicao_5: 'Posição 5',
  posicao_6: 'Posição 6',
  posicao_7: 'Posição 7',
  posicao_8: 'Posição 8',
  posicao_9: 'Posição 9',
  posicao_10: 'Posição 10',
  posicao_mais: 'Depois da 10ª (ex.: "Há mais de dez pessoas na sua frente")',
  oferta_retorno: 'Oferta de retorno (ex.: "Para receber nossa ligação sem perder o lugar, tecle 1")',
  retorno_ok: 'Confirmação do retorno (ex.: "Pronto, vamos ligar para você. Obrigado!")',
  pesquisa: 'Pesquisa ao fim da ligação (ex.: "De 1 a 5, como foi o atendimento?")',
  pesquisa_obrigado: 'Agradecimento da pesquisa',
} as const;
export type PromptName = keyof typeof PROMPTS;
export const isPromptName = (n: string): n is PromptName => Object.hasOwn(PROMPTS, n);

/** Áudios próprios de uma fila (valem no lugar dos do canal). */
export const QUEUE_PROMPTS = {
  aviso: 'Aviso ao entrar nesta fila (toca uma vez)',
  espera: 'Espera desta fila (em repetição). Sem ele, vale o áudio de espera do canal',
} as const;
export type QueuePromptName = keyof typeof QUEUE_PROMPTS;
export const isQueuePromptName = (n: string): n is QueuePromptName => Object.hasOwn(QUEUE_PROMPTS, n);

/** Pasta dos áudios de um canal (id) ou de uma fila (q_id), dentro do volume que o Asterisk lê. */
export const queueSounds = (queueId: string) => `q_${queueId}`;
export const promptPath = (folder: string, name: string) => join(config.voice.soundsDir, folder, `${name}.wav`);

/** Converte para o formato de telefone e grava (troca o arquivo de uma vez, sem deixar pela metade). */
export async function savePrompt(folder: string, name: string, upload: Buffer) {
  const audio = await toTelephonyWav(upload);
  const dir = join(config.voice.soundsDir, folder);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, audio.wav, { mode: 0o640 });
  await rename(tmp, promptPath(folder, name));
  return audio;
}

/** Áudios que vêm com a API, numa pasta à parte dentro do volume que o Asterisk lê. */
const DEFAULT_SOUNDS = '_padrao';
export async function installDefaultSounds() {
  const dir = join(config.voice.soundsDir, DEFAULT_SOUNDS);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.gravacao.${process.pid}.${Date.now()}.tmp`);
  await copyFile(new URL('../../assets/aviso_gravacao.wav', import.meta.url), tmp);
  await rename(tmp, promptPath(DEFAULT_SOUNDS, 'gravacao'));
}

/** Aviso de gravação da linha (o enviado pelo administrador ou o padrão). '' se nenhum existe: aí não se grava. */
export async function recordingNotice(channelId: string): Promise<string> {
  for (const folder of [channelId, DEFAULT_SOUNDS]) {
    if (await access(promptPath(folder, 'gravacao')).then(() => true, () => false)) return `sound:omnidesk/${folder}/gravacao`;
  }
  return '';
}

export const removePrompt = (folder: string, name: string) => rm(promptPath(folder, name), { force: true });
export const removeSounds = (folder: string) => rm(join(config.voice.soundsDir, folder), { recursive: true, force: true });
