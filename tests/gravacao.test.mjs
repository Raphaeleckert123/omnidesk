// Compactação das gravações: WAV do Asterisk → Opus. Confere tamanho, duração e som, e que na dúvida o original fica.
// Usa a API compilada (apps/api/dist), sem banco. Uso: node gravacao.test.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { getPriority } from 'node:os';

const D = new URL('../apps/api/dist/', import.meta.url);
const { wavToOpus, opusToWav } = await import(new URL('media/audio/opus-codec.js', D));
const { demuxOpus, muxOpus, opusSeconds } = await import(new URL('media/audio/ogg-opus.js', D));
const { parseWav, wavFile } = await import(new URL('media/audio/wav-file.js', D));
const { byteRange } = await import(new URL('media/media.controller.js', D));
const { config } = await import(new URL('config.js', D));
const { compactRecording, decodeOpus } = await import(new URL('media/audio/recording-audio.js', D));

let falhas = 0;
const check = (ok, nome) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${nome}`); if (!ok) falhas++; };
const recusa = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

const voz = readFileSync(new URL('../apps/api/assets/aviso_gravacao.wav', import.meta.url)); // voz de verdade, 8 kHz
const info = parseWav(voz), pcm = voz.subarray(info.dataStart, info.dataStart + info.dataBytes);
const repete = (bytes) => { const out = Buffer.alloc(bytes); for (let o = 0; o < bytes; o += pcm.length) pcm.copy(out, o); return out; };
const wav = (dados, fmt = info.fmt) => wavFile(fmt, dados);
/** Semelhança de forma de onda (1 = idêntica), com o áudio aberto trazido de 16 para 8 kHz. */
function semelhanca(original, aberto) {
  const n = Math.min(original.length / 2, Math.floor(aberto.length / 4)); let melhor = 0;
  for (let d = -12; d <= 12; d++) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 100; i < n - 100; i++) { const a = original.readInt16LE(i * 2), b = aberto.readInt16LE((i + d) * 4); ab += a * b; aa += a * a; bb += b * b; }
    melhor = Math.max(melhor, ab / Math.sqrt(aa * bb));
  }
  return melhor;
}

// ---- Som ----
const minuto = wav(repete(960_000)), ogg = wavToOpus(minuto);
check(ogg.length * 7 < minuto.length, `um minuto: de ${Math.round(minuto.length / 1000)} KB para ${Math.round(ogg.length / 1000)} KB (${(minuto.length / ogg.length).toFixed(1)} vezes menor)`);
check(Math.abs(opusSeconds(ogg) - 60) < 0.1, `mesma duração (${opusSeconds(ogg).toFixed(2)} s)`);
const aberto = opusToWav(ogg), ab = parseWav(aberto), s = semelhanca(repete(960_000), aberto.subarray(ab.dataStart));
check(ab.byteRate === 32_000 && s > 0.9, `aberto de novo, é a mesma voz (semelhança ${s.toFixed(3)})`);
for (const amostras of [1, 479, 480, 481, 8000, 56_983]) {
  const fim = (f) => Number(f.readBigUInt64LE(f.lastIndexOf('OggS') + 6)) - 312;
  const o = wavToOpus(wav(repete(amostras * 2)));
  if (fim(o) !== amostras * 6) check(false, `duração exata com ${amostras} amostras`);
}
check(true, 'duração exata em qualquer tamanho, até uma amostra só');
check(demuxOpus(ogg).packets.length === 1001 && ogg.toString('latin1').split('OggS').length - 1 >= 60, 'uma página por segundo: dá para pular no áudio');
check(wavToOpus(wav(Buffer.alloc(160_000))).length < 5000, 'silêncio também é aceito');

// ---- Na dúvida, fica o original ----
const formato = (canais, taxa, bits) => { const f = Buffer.from(info.fmt); f.writeUInt16LE(canais, 2); f.writeUInt32LE(taxa, 4); f.writeUInt16LE(bits, 14); return f; };
check(!!recusa(() => wavToOpus(wav(pcm, formato(2, 8000, 16)))) && !!recusa(() => wavToOpus(wav(pcm, formato(1, 44_100, 16)))) && !!recusa(() => wavToOpus(wav(pcm, formato(1, 8000, 8)))), 'estéreo, taxa ou bits fora do previsto: não compacta');
check(!!recusa(() => wavToOpus(wav(Buffer.alloc(0)))) && !!recusa(() => wavToOpus(Buffer.from('não é som'))), 'arquivo vazio ou que não é WAV: não compacta');
const pronto = await compactRecording(minuto);
check(pronto.mimeType === 'audio/ogg' && pronto.ext === 'ogg' && pronto.buffer.equals(ogg), 'fora do processo principal, o mesmo resultado');
const estereo = wav(pcm, formato(2, 8000, 16)), igual = await compactRecording(estereo);
check(igual.ext === 'wav' && igual.buffer === estereo, 'o que não dá para compactar é guardado como veio');
// O compactador fica pronto na memória: um áudio recusado não o derruba, e a segunda gravação não paga para carregar de novo.
const gasto = async (f) => { const a = process.cpuUsage(); await f(); const b = process.cpuUsage(a); return Math.round((b.user + b.system) / 1000); };
const curta = wav(pcm.subarray(0, 160_000));
for (let i = 0; i < 5; i++) await compactRecording(curta);
const cada = Math.round(await gasto(async () => { for (let i = 0; i < 10; i++) await compactRecording(curta); }) / 10);
check((await compactRecording(estereo)).ext === 'wav' && (await compactRecording(minuto)).buffer.equals(ogg), 'depois de recusar um áudio, o compactador segue bom para o próximo');
check(cada < 90, `gravação de 10 segundos: ${cada} ms de processador, sem carregar o compactador de novo`);
config.voice.recordingFormat = 'wav';
const desligado = await compactRecording(minuto);
check(desligado.ext === 'wav' && desligado.buffer === minuto, 'RECORDING_FORMAT=wav: guarda como sai do Asterisk');
config.voice.recordingFormat = 'opus';
// Prioridade de cada thread deste processo (campo "nice" do Linux): só a que compacta cede a vez.
const vezes = () => readdirSync('/proc/self/task').map((t) => { try { return Number(readFileSync(`/proc/self/task/${t}/stat`, 'utf8').split(') ')[1].split(' ')[16]); } catch { return 0; } });
let voltas = 0, cedeu = 0; const bate = setInterval(() => { voltas++; if (voltas % 5 === 0) cedeu = Math.max(cedeu, vezes().filter((n) => n === 19).length); }, 10);
const t0 = Date.now(), varias = await Promise.all(Array.from({ length: 6 }, () => compactRecording(wav(repete(1_920_000))))), ms = Date.now() - t0;
clearInterval(bate);
if (process.platform === 'linux') check(cedeu >= 1 && getPriority() === 0, `compactar cede a vez para o atendimento (${cedeu} em prioridade baixa, o resto na normal)`);
check(varias.every((v) => v.ext === 'ogg'), `seis gravações de 2 minutos ao mesmo tempo: todas compactadas (${ms} ms)`);
check(voltas > ms / 10 / 2, `e o sistema seguiu respondendo enquanto isso (${voltas} batidas em ${ms} ms)`);

// ---- Arquivo malicioso ou corrompido (áudio enviado por cliente passa pela mesma leitura) ----
const falso = Buffer.from(ogg); falso.writeBigUInt64LE(2n ** 60n, falso.lastIndexOf('OggS') + 6);
check(Math.abs(opusSeconds(falso) - 60) < 0.1, 'duração forjada no arquivo não conta: vale a soma do que há dentro');
const inflado = muxOpus(Array.from({ length: 60_000 }, () => Buffer.from([0x18])), 8000, 480, 1);
check(opusSeconds(inflado) <= inflado.length / 100, 'pacotes vazios não inflam a cota de minutos');
let caiu = 0;
for (let i = 0; i < 300; i++) {
  const x = Buffer.from(ogg.subarray(0, 4000)); for (let k = 0; k < 1 + (i % 9); k++) x[(i * 7919 + k * 104_729) % x.length] = (i * 31 + k) & 255;
  try { opusSeconds(x); demuxOpus(x.subarray(0, (i * 13) % x.length)); } catch { caiu++; }
}
check(caiu === 0, 'arquivo cortado ou embaralhado não derruba a leitura');
check(opusSeconds(Buffer.from('OggS')) === null && opusSeconds(minuto) === null, 'o que não é Opus é reconhecido como tal');
check((await decodeOpus(Buffer.from('OggS lixo'.repeat(20)))) === null, 'áudio que não abre: segue como veio, sem erro');

// ---- Trechos ----
const r = (h, n = 1000) => JSON.stringify(byteRange(h, n));
check(r('bytes=0-') === '{"start":0,"end":999}' && r('bytes=0-1') === '{"start":0,"end":1}' && r('bytes=990-5000') === '{"start":990,"end":999}' && r('bytes=-5') === '{"start":995,"end":999}' && r('bytes=-5000') === '{"start":0,"end":999}', 'trechos do tocador');
check(r('bytes=1000-') === '"invalid"' && r('bytes=-0') === '"invalid"' && r('bytes=5-2') === 'null' && r('bytes=0-1,5-6') === 'null' && r(undefined) === 'null' && r('bytes=-') === 'null', 'trechos inválidos');

console.log(falhas ? `\n${falhas} falha(s)` : '\nTodos os testes das gravações passaram');
process.exit(falhas ? 1 : 0);
