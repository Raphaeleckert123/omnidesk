import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { createWriteStream, mkdirSync, readdirSync, rmSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

const DAY_MS = 86_400_000;

/**
 * Logger da API: escreve na saída padrão (docker logs) como sempre e, com LOG_DIR, também num arquivo por dia
 * (api-AAAA-MM-DD.log), apagando os mais antigos que LOG_KEEP_DAYS. Esses arquivos entram no backup.
 * Se a pasta não puder ser gravada, avisa uma vez e segue só na saída padrão.
 */
export class FileLogger extends ConsoleLogger {
  private stream: WriteStream | null = null;
  private day = '';
  private disabled = false;

  constructor(private readonly dir: string, private readonly keepDays: number) {
    super();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o750 });
    } catch (err) {
      this.disable(err);
    }
  }

  protected printMessages(
    messages: unknown[],
    context = '',
    logLevel: LogLevel = 'log',
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
    params?: Record<string, any>,
  ): void {
    super.printMessages(messages, context, logLevel, writeStreamType, errorStack, params);
    if (this.disabled) return;
    const text = messages.map((m) => (typeof m === 'string' ? m : inspect(m, { depth: 4, breakLength: Infinity }))).join(' ');
    const stack = typeof errorStack === 'string' ? `\n${errorStack}` : '';
    this.write(`${new Date().toISOString()} ${logLevel.toUpperCase()} [${context}] ${text}${stack}\n`);
  }

  private write(line: string) {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day || !this.stream) {
      this.stream?.end();
      this.day = today;
      this.stream = createWriteStream(join(this.dir, `api-${today}.log`), { flags: 'a', mode: 0o640 });
      this.stream.on('error', (err) => this.disable(err));
      this.prune();
    }
    this.stream.write(line);
  }

  private prune() {
    const limit = Date.now() - this.keepDays * DAY_MS;
    try {
      for (const f of readdirSync(this.dir)) {
        const m = /^api-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
        if (m && Date.parse(m[1]) < limit) rmSync(join(this.dir, f), { force: true });
      }
    } catch {
      // limpeza é melhor esforço
    }
  }

  private disable(err: unknown) {
    if (this.disabled) return;
    this.disabled = true;
    this.stream = null;
    process.stderr.write(`[logger] não consegui gravar logs em ${this.dir} (${(err as Error)?.message ?? err}); seguindo só na saída padrão\n`);
  }
}
