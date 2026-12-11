import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../common/decorators.js';
import { MediaService } from './media.service.js';

const INLINE = /^(image|audio|video)\//;

/** Download de anexos por link assinado e temporário (gerado só para quem pode ver a conversa). */
@Public()
@SkipThrottle()
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: Response) {
    if (!this.media.verify(id, exp, sig)) throw new NotFoundException();
    const found = await this.media.open(id);
    if (!found) throw new NotFoundException();
    const { media, stream } = found;
    res.setHeader('Content-Type', media.mimeType);
    res.setHeader('Content-Length', String(media.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', `${INLINE.test(media.mimeType) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(media.fileName)}`);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }
}
