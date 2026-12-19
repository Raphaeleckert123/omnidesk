'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, ErrorText, Field, Input } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';

export default function SetupPage() {
  const { setup } = useAuth();
  const router = useRouter();
  const [form, setForm] = useState({ setupCode: '', companyName: '', name: '', email: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Depois da instalação esta página não serve mais: volta para o login.
  useEffect(() => { api.get<{ setupRequired?: boolean }>('/auth/config').then((c) => { if (!c.setupRequired) router.replace('/login'); }).catch(() => {}); }, [router]);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await setup(form);
      router.replace('/inbox');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="relative flex min-h-full items-center justify-center overflow-hidden p-4">
      <div className="login-aurora" aria-hidden><span /><span /><span /></div>
      <div className="relative w-full max-w-sm">
        <h1 className="mb-6 animate-fade-up text-center text-2xl font-semibold">Primeiro <span className="rgb-text">acesso</span></h1>
        <form onSubmit={submit} style={{ animationDelay: '90ms' }}
          className="glow-border animate-fade-up space-y-4 rounded-2xl border border-slate-200 bg-white/85 p-6 shadow-xl shadow-slate-900/5 backdrop-blur">
          <p className="text-sm text-slate-600">Nenhum usuário cadastrado ainda. Crie o administrador do sistema. O código de instalação aparece no log do servidor (<code>docker compose logs api</code>) ou é o definido em <code>SETUP_CODE</code>.</p>
          <Field label="Código de instalação"><Input required autoComplete="off" value={form.setupCode} onChange={set('setupCode')} autoFocus /></Field>
          <Field label="Nome da empresa"><Input required value={form.companyName} onChange={set('companyName')} /></Field>
          <Field label="Seu nome"><Input required value={form.name} onChange={set('name')} /></Field>
          <Field label="E-mail"><Input type="email" autoComplete="username" required value={form.email} onChange={set('email')} /></Field>
          <Field label="Senha" hint="Mínimo de 10 caracteres, com maiúscula, minúscula e número.">
            <Input type="password" autoComplete="new-password" required minLength={10} value={form.password} onChange={set('password')} />
          </Field>
          <ErrorText>{error}</ErrorText>
          <Button type="submit" className="shine w-full" disabled={busy}>{busy ? 'Criando...' : 'Criar administrador'}</Button>
        </form>
      </div>
    </main>
  );
}
