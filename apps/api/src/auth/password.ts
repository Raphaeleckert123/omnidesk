import * as argon2 from 'argon2';
import { fork, type ChildProcess } from 'node:child_process';

/**
 * Conferir uma senha é pesado de propósito (64 MB e uns 140 ms de processador): é o que protege as senhas se o banco vazar.
 * No começo do turno, com todos entrando juntos, isso ocupava os núcleos e travava quem já atendia. Aqui a conta é a mesma,
 * mas feita num processo à parte, com prioridade menor: quem atende passa na frente.
 */
const ANSWER_MS = 10_000;
/** Sem ninguém entrando por este tempo, o processo sai e devolve a memória. */
const IDLE_MS = 5 * 60_000;

type Answer = { id: number; ok?: boolean; failed?: boolean };
let helper: ChildProcess | null = null;
let idle: NodeJS.Timeout | undefined;
let seq = 0;
const pending = new Map<number, (a: Answer | null) => void>();

function start(): ChildProcess {
  // Sem as variáveis do sistema (senhas do banco, chaves): ele não precisa de nenhuma. Duas senhas por vez.
  const p = fork(new URL('./password-process.js', import.meta.url), [], { env: { UV_THREADPOOL_SIZE: '2' }, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const gone = () => {
    if (helper !== p) return;
    helper = null;
    for (const answer of [...pending.values()]) answer(null);
  };
  p.on('message', (a: Answer) => pending.get(a.id)?.(a));
  p.once('error', gone);
  p.once('exit', gone);
  p.unref();
  p.channel?.unref();
  return p;
}

function ask(hash: string, password: string): Promise<Answer | null> {
  return new Promise((resolve) => {
    const id = ++seq;
    const done = (a: Answer | null) => {
      clearTimeout(late);
      pending.delete(id);
      clearTimeout(idle);
      if (!pending.size) idle = setTimeout(() => { const p = helper; helper = null; if (p?.connected) p.disconnect(); }, IDLE_MS).unref();
      resolve(a);
    };
    const late = setTimeout(() => done(null), ANSWER_MS);
    pending.set(id, done);
    clearTimeout(idle);
    try {
      helper ??= start();
      helper.send({ id, hash, password }, (err) => { if (err) done(null); });
    } catch { done(null); }
  });
}

/** Confere a senha. Se o processo à parte cair ou demorar, confere aqui mesmo: ninguém fica sem entrar por isso. */
export async function checkPassword(hash: string, password: string): Promise<boolean> {
  const a = await ask(hash, password);
  return a && !a.failed ? a.ok === true : argon2.verify(hash, password);
}
