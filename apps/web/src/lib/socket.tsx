'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getAccessToken, refreshSession } from './api';
import { apiOrigin } from './origin';

const Ctx = createContext<{ socket: Socket | null; connected: boolean; returns: number }>({ socket: null, connected: false, returns: 0 });

/** Conexão em tempo real do atendente. Reconecta sozinha usando o token mais recente. */
export function SocketProvider({ children }: { children: ReactNode }) {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [returns, setReturns] = useState(0); // quantas vezes a conexão caiu e voltou

  useEffect(() => {
    const s = io(`${apiOrigin()}/agents`, {
      auth: (cb) => cb({ token: getAccessToken() }),
      transports: ['websocket', 'polling'],
    });
    let first = true;
    s.on('connect', () => { setConnected(true); if (!first) setReturns((n) => n + 1); first = false; });
    s.on('disconnect', async (reason) => {
      setConnected(false);
      // Servidor derrubou a conexão (token expirado, sessão revogada): renova e reconecta, ou volta ao login.
      if (reason === 'io server disconnect') {
        if (await refreshSession()) s.connect();
        else window.location.assign('/login');
      }
    });
    setSocket(s);
    return () => { s.close(); };
  }, []);

  return <Ctx.Provider value={{ socket, connected, returns }}>{children}</Ctx.Provider>;
}

export function useSocket() {
  return useContext(Ctx);
}

/** Inscreve um handler em um evento do socket enquanto o componente estiver montado. */
export function useSocketEvent<T>(event: string, handler: (payload: T) => void) {
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    socket.on(event, handler);
    return () => { socket.off(event, handler); };
  }, [socket, event, handler]);
}

/**
 * Roda quando a conexão cai e volta. O que aconteceu nesse intervalo não é reenviado pelo servidor: quem mostra dados
 * ao vivo busca de novo aqui. Vale também para o componente que abriu enquanto estava sem conexão.
 */
export function useReconnected(handler: () => unknown) {
  const { returns } = useSocket();
  const seen = useRef(returns);
  useEffect(() => {
    if (seen.current === returns) return;
    seen.current = returns;
    void handler();
  }, [returns, handler]);
}
