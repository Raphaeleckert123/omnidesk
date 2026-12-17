import { BadRequestException } from '@nestjs/common';

/** Áudios que o administrador pode enviar para cada canal de voz. */
export const PROMPTS = {
  saudacao: 'Saudação (toca ao atender; avise aqui se a chamada é gravada)',
  documento: 'Pedido do documento (ex.: "Digite seu CPF ou CNPJ e tecle jogo da velha")',
  menu: 'Menu da URA (ex.: "Para financeiro, tecle 1...")',
  espera: 'Espera na fila (toca em repetição enquanto o cliente aguarda)',
  fora_horario: 'Fora do horário de atendimento',
  sem_atendimento: 'Tempo de espera esgotado / ninguém disponível',
} as const;
export type PromptName = keyof typeof PROMPTS;
export const isPromptName = (n: string): n is PromptName => Object.hasOwn(PROMPTS, n);

export const MAX_PROMPT_BYTES = 5 * 1024 * 1024;

/**
 * Aceita só WAV PCM 16 bits, mono, 8 kHz: é o formato que o Asterisk toca sem converter (mais leve, escala
 * melhor). Para converter: ffmpeg -i entrada.mp3 -ar 8000 -ac 1 -acodec pcm_s16le saida.wav
 */
export function assertTelephonyWav(buf: Buffer) {
  const hint = 'Envie WAV mono, 8000 Hz, 16 bits. Para converter: ffmpeg -i audio.mp3 -ar 8000 -ac 1 -acodec pcm_s16le audio.wav';
  if (buf.length < 44 || buf.length > MAX_PROMPT_BYTES) throw new BadRequestException(`Áudio vazio ou maior que 5 MB. ${hint}`);
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new BadRequestException(`O arquivo não é WAV. ${hint}`);
  // Procura o bloco "fmt " (pode haver outros blocos antes).
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      if (off + 24 > buf.length) break;
      const format = buf.readUInt16LE(off + 8);
      const channels = buf.readUInt16LE(off + 10);
      const rate = buf.readUInt32LE(off + 12);
      const bits = buf.readUInt16LE(off + 22);
      if (format !== 1 || channels !== 1 || rate !== 8000 || bits !== 16) {
        throw new BadRequestException(`Formato do WAV: ${channels} canal(is), ${rate} Hz, ${bits} bits. ${hint}`);
      }
      return;
    }
    off += 8 + size + (size % 2);
  }
  throw new BadRequestException(`WAV sem cabeçalho de formato. ${hint}`);
}
