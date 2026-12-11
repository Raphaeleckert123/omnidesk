'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getAccessToken, refreshSession } from './api';

const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'http://localhost:3001';
const Ctx = createContext<{ socket: Socket | null; connected: boolean }>({ socket: null, connected: false });

/** Conexão em tempo real do atendente. Reconecta sozinha usando o token mais recente. */
export function SocketProvider({ children }: { children: ReactNode }) {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const s = io(`${WS_URL}/agents`, {
      auth: (cb) => cb({ token: getAccessToken() }),
      transports: ['websocket', 'polling'],
    });
    s.on('connect', () => setConnected(true));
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

  return <Ctx.Provider value={{ socket, connected }}>{children}</Ctx.Provider>;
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
