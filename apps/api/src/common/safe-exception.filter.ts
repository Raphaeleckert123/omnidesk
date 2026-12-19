import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const GENERIC: Record<number, string> = {
  400: 'Requisição inválida', 401: 'Não autorizado', 403: 'Sem permissão para esta ação', 404: 'Não encontrado', 405: 'Método não permitido',
  408: 'Tempo esgotado', 409: 'Conflito', 413: 'Conteúdo grande demais', 415: 'Tipo de conteúdo não aceito', 422: 'Dados inválidos',
  429: 'Muitas requisições', 431: 'Cabeçalho grande demais',
};
const STATUS_NAME: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 422: 'Unprocessable Entity', 429: 'Too Many Requests' };

/**
 * Mensagens que o framework ou uma biblioteca montam sozinhas (e repetem o que o cliente mandou, o caminho pedido ou o nome da biblioteca)
 * viram textos fixos. As mensagens escritas pela própria aplicação, em português, passam como estão: a tela precisa delas.
 */
export function cleanMessage(status: number, message: string): string {
  if (/^Cannot [A-Z]+ \//.test(message)) return GENERIC[404]!;
  if (/uuid is expected|Validation failed \(/i.test(message)) return 'Identificador inválido';
  if (/JSON|Unexpected (token|end|non-whitespace)|is not valid/i.test(message)) return 'Corpo da requisição inválido (JSON mal formado)';
  if (/Decompression failed|incorrect header check|unexpected end of file|invalid (stored block|distance|code)|zlib/i.test(message)) return 'Corpo da requisição inválido';
  if (/Failed to decode param|URI malformed/i.test(message)) return 'Endereço inválido';
  if (/request entity too large|payload too large/i.test(message)) return GENERIC[413]!;
  if (/unsupported charset|encoding unsupported|content encoding/i.test(message)) return GENERIC[415]!;
  return message;
}

/** Erros de bibliotecas (corpo da requisição, URL malformada...) trazem um código HTTP e a flag `expose`. */
const httpLike = (e: unknown): e is { status?: number; statusCode?: number; expose?: boolean } => !!e && typeof e === 'object' && ('status' in e || 'statusCode' in e);

/**
 * Última barreira: nenhum erro devolve pilha de execução, caminho do servidor, SQL, nome de biblioteca nem eco da entrada.
 * O detalhe completo vai só para o log do servidor.
 */
@Catch()
export class SafeExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Erro');

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') return;
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    if (res.headersSent) return;

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let error: string | undefined;
    let extra: Record<string, unknown> = {}; // campos próprios da resposta (ex.: lista de erros de validação de um fluxo): a tela precisa deles

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r = exception.getResponse();
      const m = typeof r === 'string' ? r : (r as { message?: string | string[] }).message ?? exception.message;
      message = Array.isArray(m) ? m : cleanMessage(status, String(m));
      error = typeof r === 'object' ? (r as { error?: string }).error : undefined;
      if (typeof r === 'object' && r) extra = { ...(r as Record<string, unknown>) };
      if (status >= 500) this.logger.warn(`${req.method} ${req.path} → ${status}: ${String(m).slice(0, 300)}`);
    } else if (httpLike(exception) && ((exception.status ?? exception.statusCode) ?? 0) >= 400 && ((exception.status ?? exception.statusCode) ?? 0) < 500) {
      status = (exception.status ?? exception.statusCode)!;
      message = GENERIC[status] ?? GENERIC[400]!;
      if (status === 400 && exception instanceof Error) message = cleanMessage(status, exception.message) === exception.message ? GENERIC[400]! : cleanMessage(status, exception.message);
      error = STATUS_NAME[status];
    } else {
      // Erro inesperado: o detalhe fica no log (com a pilha) e quem pediu só recebe o aviso genérico.
      this.logger.error(`${req.method} ${req.path}: ${exception instanceof Error ? exception.stack ?? exception.message : String(exception)}`);
    }
    res.status(status).json(status === 500 && !error ? { statusCode: 500, message } : { ...extra, message, ...(error ? { error } : {}), statusCode: status });
  }
}

/** Fecha o que o Nest não pega: caminho sem rota fora de /api (a página HTML padrão do Express) e erros de middlewares anteriores. */
export function finalHandlers() {
  const notFound = (_req: Request, res: Response) => { res.status(404).json({ message: GENERIC[404], statusCode: 404 }); };
  const onError = (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = httpLike(err) ? ((err.status ?? err.statusCode) ?? 500) : 500;
    new Logger('Erro').warn(`${req.method} ${req.path}: ${err instanceof Error ? err.message : String(err)}`);
    res.status(status >= 400 && status < 600 ? status : 500).json({ message: status >= 500 ? 'Internal server error' : GENERIC[status] ?? GENERIC[400], statusCode: status >= 400 && status < 600 ? status : 500 });
  };
  return { notFound, onError };
}
