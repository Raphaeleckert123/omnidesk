// Conferência de senha num processo à parte, com prioridade menor que a do atendimento: mesma resposta, sem travar quem
// já atende, e ninguém fica sem entrar se esse processo cair.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const argon2 = createRequire(new URL('../apps/api/package.json', import.meta.url))('argon2');
process.env.SEGREDO_DE_TESTE = 'nao-pode-vazar';
const { checkPassword } = await import(new URL('../apps/api/dist/auth/password.js', import.meta.url));
let fails = 0;
const check = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FALHA'} ${label}`); if (!cond) fails++; };
const filho = () => { try { return execFileSync('pgrep', ['-P', String(process.pid), '-f', 'password-process']).toString().trim().split('\n')[0]; } catch { return ''; } };
const hash = await argon2.hash('Certa-123', { type: argon2.argon2id });

check(await checkPassword(hash, 'Certa-123') === true, 'senha certa entra');
check(await checkPassword(hash, 'errada') === false && await checkPassword(hash, '') === false, 'senha errada não entra');
check(await checkPassword('isto não é um hash', 'x').then(() => false, () => true), 'registro estragado no banco: erro, nunca "certa"');
check(await checkPassword(hash, 'Certa-123') === true, 'e segue conferindo depois do erro');

const pid = filho();
check(!!pid, 'a conta é feita num processo à parte');
if (process.platform === 'linux') {
  const antes = process.cpuUsage();
  const varias = Promise.all(Array.from({ length: 12 }, (_, i) => checkPassword(hash, i % 3 ? 'Certa-123' : 'errada')));
  await new Promise((r) => setTimeout(r, 60));
  const nices = readdirSync(`/proc/${pid}/task`).map((t) => { try { return Number(readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8').split(') ')[1].split(' ')[16]); } catch { return 10; } });
  const r = await varias, uso = process.cpuUsage(antes);
  check(r.every((ok, i) => ok === !!(i % 3)), 'doze pessoas entrando juntas: cada uma com a sua resposta');
  check(nices.length > 0 && nices.every((n) => n === 10), `com prioridade menor em todas as threads (${[...new Set(nices)]})`);
  check((uso.user + uso.system) / 1000 < 300, `sem gastar o processador do motor (${Math.round((uso.user + uso.system) / 1000)} ms para 12 senhas)`);
  check(!readFileSync(`/proc/${pid}/environ`, 'utf8').includes('nao-pode-vazar') && !readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('Certa'), 'ele não recebe os segredos do sistema, nem a senha na linha de comando');
}

const nomeio = Promise.all(Array.from({ length: 8 }, (_, i) => checkPassword(hash, i % 2 ? 'Certa-123' : 'errada')));
process.kill(Number(pid), 'SIGKILL');
check((await nomeio).every((ok, i) => ok === !!(i % 2)), 'processo derrubado no meio: as oito respostas saem certas assim mesmo');
check(await checkPassword(hash, 'Certa-123') === true && !!filho() && filho() !== pid, 'e outro é ligado no lugar');

if (fails) { console.log(`${fails} FALHA(S)`); process.exit(1); }
console.log('Todos os testes das senhas passaram');
// Sem process.exit: se o processo à parte segurasse este, o teste não terminaria.
