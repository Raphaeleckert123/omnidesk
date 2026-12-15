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

function wsOrigins(host: string | null): string {
  try {
    const u = new URL(WS_URL);
    // Painel aberto por IP/nome da rede (ex.: http://192.168.0.10:3000) com a API em "localhost": o tempo real vai
    // para a mesma máquina do painel (lib/origin.ts faz a mesma troca no navegador).
    if (host && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) u.hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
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
  const isHttps = (request.headers.get('x-forwarded-proto') ?? request.nextUrl.protocol.replace(':', '')).split(',')[0]!.trim() === 'https';
  // Só a tela de canais fala com o Facebook (janela de conexão do WhatsApp).
  const meta = request.nextUrl.pathname === '/admin/channels';
  const fb = meta ? ' https://*.facebook.com https://connect.facebook.net' : '';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    // Atributos style="" (editor de fluxos, Tailwind) não aceitam nonce.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' blob: data:${meta ? ' https://*.facebook.com https://*.fbcdn.net' : ''}`,
    // Service worker dos avisos (sw.js). Sem isto o navegador cairia na regra de script-src e recusaria o registro.
    "worker-src 'self' blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${wsOrigins(request.headers.get('host'))}${sipOrigin()}${fb}${isDev ? ' ws://localhost:* http://localhost:*' : ''}`,
    ...(meta ? [`frame-src${fb}`] : []),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Só quando a página veio por HTTPS: por http:// (IP da rede interna) o navegador trocaria os arquivos do painel por https e a tela ficaria carregando.
    ...(isDev || !isHttps ? [] : ['upgrade-insecure-requests']),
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
