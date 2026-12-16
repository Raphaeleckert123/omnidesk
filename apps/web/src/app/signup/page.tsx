'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, ErrorText, Field, Input } from '@/components/ui';
import { useAuth } from '@/lib/auth';

export default function SignupPage() {
  const { signup } = useAuth();
  const router = useRouter();
  const [form, setForm] = useState({ companyName: '', name: '', email: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await signup(form);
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
        <h1 className="mb-6 animate-fade-up text-center text-2xl font-semibold">Criar conta da <span className="rgb-text">empresa</span></h1>
        <form onSubmit={submit} style={{ animationDelay: '90ms' }}
          className="glow-border animate-fade-up space-y-4 rounded-2xl border border-slate-200 bg-white/85 p-6 shadow-xl shadow-slate-900/5 backdrop-blur">
          <Field label="Nome da empresa"><Input required value={form.companyName} onChange={set('companyName')} autoFocus /></Field>
          <Field label="Seu nome"><Input required value={form.name} onChange={set('name')} /></Field>
          <Field label="E-mail"><Input type="email" autoComplete="username" required value={form.email} onChange={set('email')} /></Field>
          <Field label="Senha" hint="Mínimo de 10 caracteres, com maiúscula, minúscula e número.">
            <Input type="password" autoComplete="new-password" required minLength={10} value={form.password} onChange={set('password')} />
          </Field>
          <ErrorText>{error}</ErrorText>
          <Button type="submit" className="shine w-full" disabled={busy}>{busy ? 'Criando...' : 'Criar conta'}</Button>
        </form>
        <p className="mt-4 text-center text-sm text-slate-500">
          Já tem conta? <Link href="/login" className="font-medium text-brand-600 hover:underline">Entrar</Link>
        </p>
      </div>
    </main>
  );
}
