'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, refreshSession, setAccessToken } from './api';
import type { Me } from './types';

type LoginResult = { mfaRequired: true; mfaToken: string } | { mfaRequired?: false };

interface AuthState {
  user: Me | null;
  loading: boolean;
  login(email: string, password: string): Promise<LoginResult>;
  verifyMfa(mfaToken: string, code: string): Promise<void>;
  signup(data: { companyName: string; name: string; email: string; password: string }): Promise<void>;
  setup(data: { setupCode: string; companyName: string; name: string; email: string; password: string }): Promise<void>;
  logout(): Promise<void>;
  reload(): Promise<void>;
  setUser(u: Me): void;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setUser(await api.get<Me>('/auth/me'));
  }, []);

  // Ao abrir o app, tenta recuperar a sessão pelo cookie.
  useEffect(() => {
    refreshSession()
      .then(async (ok) => { if (ok) await reload(); })
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, [reload]);

  const accept = useCallback(async (data: { accessToken: string }) => {
    setAccessToken(data.accessToken);
    await reload();
  }, [reload]);

  const value: AuthState = {
    user,
    loading,
    setUser,
    reload,
    async login(email, password) {
      const res = await api.post<{ accessToken?: string; mfaRequired?: boolean; mfaToken?: string }>('/auth/login', { email, password });
      if (res.mfaRequired && res.mfaToken) return { mfaRequired: true, mfaToken: res.mfaToken };
      await accept(res as { accessToken: string });
      return {};
    },
    async verifyMfa(mfaToken, code) {
      await accept(await api.post<{ accessToken: string }>('/auth/2fa/verify', { mfaToken, code }));
    },
    async signup(data) {
      await accept(await api.post<{ accessToken: string }>('/auth/signup', data));
    },
    async setup(data) {
      await accept(await api.post<{ accessToken: string }>('/auth/setup', data));
    },
    async logout() {
      await api.post('/auth/logout').catch(() => {});
      setAccessToken(null);
      setUser(null);
    },
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth fora do AuthProvider');
  return ctx;
}
