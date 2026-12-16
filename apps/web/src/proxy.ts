import { NextResponse, type NextRequest } from 'next/server';

// Endereço do tempo real (Socket.IO). Em produção atrás do Caddy é o mesmo domínio do painel.
const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'http://localhost:3001';

// Softphone falando direto com o Asterisk (sem Caddy na frente), ex.: ws://localhost:8088/ws. Vazio = mesmo domínio.
const SIP_WS_URL = process.env.VOIP_SIP_WS_URL;

function sipOrigin(): string {
  try {
    return SIP_WS_URL ? ` ${new URL(SIP_WS_URL).origin}` : '';
  } catch {
    return '';
  }
}

function wsOrigins(): string {
  try {
    const u = new URL(WS_URL);
    const ws = `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`;
    return `${u.origin} ${ws}`;
  } catch {
    return '';
  }
}

/**
 * Content-Security-Policy com nonce por requisição: só roda script que o próprio Next marcou.
 * Mesmo que um dia apareça uma falha de XSS, o navegador recusa o script injetado.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    // Atributos style="" (editor de fluxos, Tailwind) não aceitam nonce.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${wsOrigins()}${sipOrigin()}${isDev ? ' ws://localhost:* http://localhost:*' : ''}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(isDev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
