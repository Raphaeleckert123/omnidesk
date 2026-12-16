const API_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'http://localhost:3001';

/**
 * Endereço público da API (tempo real e páginas do webchat). Painel aberto por HTTPS com a API configurada em
 * http:// (acesso pela rede local, deploy/Caddyfile.lan): o navegador recusaria, então usa o próprio domínio.
 */
export function apiOrigin(): string {
  return typeof window !== 'undefined' && location.protocol === 'https:' && API_URL.startsWith('http://') ? location.origin : API_URL;
}

/** Endereço do WebSocket SIP, pela mesma regra. */
export function sipSocketUrl(configured: string): string {
  const secure = location.protocol === 'https:';
  if (configured && !(secure && configured.startsWith('ws://'))) return configured;
  return `${secure ? 'wss' : 'ws'}://${location.host}/sip`;
}

/**
 * Navegador que esconde o IP local manda "c=0.0.0.0", que o Asterisk entende como chamada em espera e não envia
 * áudio. O caminho real do áudio vem do ICE, então qualquer outro endereço serve aqui.
 */
export const fixSdpAddress = (sdp: string) => sdp.replace(/^c=IN IP4 0\.0\.0\.0/gm, 'c=IN IP4 127.0.0.1');
