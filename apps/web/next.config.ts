import type { NextConfig } from 'next';

const API_URL = process.env.API_INTERNAL_URL ?? 'http://localhost:3001';

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  // HSTS: o navegador passa a usar só HTTPS neste domínio. Só em produção (que roda atrás do Caddy com HTTPS).
  ...(process.env.NODE_ENV === 'production'
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
];

const config: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  // O painel chama /api/* no mesmo domínio; o Next repassa para a API.
  // Assim o cookie de sessão (refresh token) fica httpOnly + SameSite=Strict.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API_URL}/api/:path*` }];
  },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      // O navegador confere sempre se há versão nova do service worker (avisos do painel).
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      // A janela de conexão do WhatsApp (Facebook) precisa conversar com esta aba.
      { source: '/admin/channels', headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' }] },
      // A janela de conexão do WhatsApp (Facebook) precisa conversar com esta aba.
      { source: '/admin/channels', headers: [{ key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' }] },
    ];
  },
};

export default config;
