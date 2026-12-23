import { Controller, Get, Headers, NotFoundException, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../common/decorators.js';
import { MediaService } from './media.service.js';

const INLINE = /^(image|audio|video)\//;

/**
 * Trecho pedido pelo tocador (cabeçalho Range): é o que deixa pular para o meio de uma gravação longa, e o Safari (iPhone)
 * nem toca sem isso. null = arquivo inteiro; 'invalid' = fora do arquivo.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < start) return null;
  return start >= size || (!m[1] && !Number(m[2])) ? 'invalid' : { start, end };
}

/** Download de anexos por link assinado e temporário (gerado só para quem pode ver a conversa). */
@Public()
@SkipThrottle()
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Headers('range') rangeHeader: string | undefined, @Res() res: Response) {
    if (!this.media.verify(id, exp, sig)) throw new NotFoundException();
    const found = await this.media.open(id);
    if (!found) throw new NotFoundException();
    const { media, file } = found;
    const range = byteRange(rangeHeader, file.length);
    res.setHeader('Content-Type', media.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', `${INLINE.test(media.mimeType) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(media.fileName)}`);
    if (range === 'invalid') { res.status(416).setHeader('Content-Range', `bytes */${file.length}`); res.end(); return; }
    if (range) { res.status(206); res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${file.length}`); }
    const body = range ? file.subarray(range.start, range.end + 1) : file;
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
  }
}
