import type { MetadataRoute } from 'next';

/** Permite "instalar" o painel no celular (Adicionar à tela inicial), abrindo direto nos atendimentos. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'OmniDesk',
    short_name: 'OmniDesk',
    description: 'Central de atendimento omnichannel',
    start_url: '/inbox',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#f8fafc',
    theme_color: '#4f46e5',
    lang: 'pt-BR',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
