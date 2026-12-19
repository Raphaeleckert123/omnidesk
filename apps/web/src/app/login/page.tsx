'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, ErrorText, Field, Input } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';

export default function LoginPage() {
  const { user, loading, login, verifyMfa } = useAuth();
  const router = useRouter();
  // No aplicativo Android (user-agent "OmniDeskApp") dá para voltar à tela de escolha do servidor.
  const [inApp, setInApp] = useState(false);
  useEffect(() => { setInApp(navigator.userAgent.includes('OmniDeskApp')); }, []);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [allowSignup, setAllowSignup] = useState(false);

  useEffect(() => { if (!loading && user) router.replace('/inbox'); }, [loading, user, router]);
  useEffect(() => { api.get<{ allowSignup: boolean; setupRequired?: boolean }>('/auth/config').then((c) => { setAllowSignup(c.allowSignup); if (c.setupRequired) router.replace('/setup'); }).catch(() => {}); }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (mfaToken) {
        await verifyMfa(mfaToken, code);
      } else {
        const res = await login(email, password);
        if (res.mfaRequired) { setMfaToken(res.mfaToken); setBusy(false); return; }
      }
      router.replace('/inbox');
    } catch (err) {
      setError((err as Error).message);
      if (mfaToken && (err as Error).message.includes('expirada')) setMfaToken(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="relative flex min-h-full items-center justify-center overflow-hidden p-4">
      <div className="login-aurora" aria-hidden><span /><span /><span /></div>
      <div className="relative w-full max-w-sm">
        <div className="mb-8 animate-fade-up text-center">
          <div className="rgb-flow animate-float mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl text-xl font-bold text-on-brand shadow-lg shadow-brand-600/30">O</div>
          <h1 className="text-2xl font-semibold">Omni<span className="rgb-text">Desk</span></h1>
          <p className="text-sm text-slate-500">Central de atendimento</p>
        </div>
        <form onSubmit={submit} style={{ animationDelay: '90ms' }}
          className="glow-border animate-fade-up space-y-4 rounded-2xl border border-slate-200 bg-white/85 p-6 shadow-xl shadow-slate-900/5 backdrop-blur">
          {!mfaToken ? (
            <>
              <Field label="E-mail">
                <Input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
              </Field>
              <Field label="Senha">
                <Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
            </>
          ) : (
            <Field label="Código de verificação" hint="Digite o código de 6 dígitos do seu aplicativo autenticador.">
              <Input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
            </Field>
          )}
          <ErrorText>{error}</ErrorText>
          <Button type="submit" className="shine w-full" disabled={busy}>{busy ? 'Entrando...' : mfaToken ? 'Verificar' : 'Entrar'}</Button>
          {mfaToken && <Button type="button" variant="ghost" className="w-full" onClick={() => { setMfaToken(null); setCode(''); }}>Voltar</Button>}
        </form>
        {inApp && !mfaToken && (
          <p className="mt-4 text-center text-sm text-slate-500"><a href="https://localhost/index.html#trocar" className="font-medium text-brand-600 hover:underline">Trocar servidor</a></p>
        )}
        {allowSignup && !mfaToken && (
          <p className="mt-4 animate-fade-up text-center text-sm text-slate-500" style={{ animationDelay: '180ms' }}>
            Nova empresa? <Link href="/signup" className="font-medium text-brand-600 hover:underline">Criar conta</Link>
          </p>
        )}
      </div>
    </main>
  );
}
