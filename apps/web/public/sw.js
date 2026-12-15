/*
 * Service worker do OmniDesk.
 * Serve só para as notificações: ao clicar num aviso, traz o painel para a frente na conversa certa.
 * De propósito NÃO intercepta requisições nem guarda nada em cache: conversas e dados de clientes
 * nunca ficam gravados no aparelho por aqui.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const id = typeof data.conversationId === 'string' ? data.conversationId : '';
  // Só abre endereços do próprio painel.
  const url = new URL(typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/inbox', self.location.origin);
  if (url.origin !== self.location.origin) return;

  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const panel = all.find((c) => new URL(c.url).origin === self.location.origin);
    if (panel) {
      await panel.focus();
      panel.postMessage({ type: 'open-conversation', conversationId: id });
      return;
    }
    await self.clients.openWindow(url.href);
  })());
});
