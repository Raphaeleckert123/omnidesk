'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useNotifySettings } from '@/components/notifications';
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { showAlert } from '@/lib/notifications';
import { useAuth } from '@/lib/auth';
import { ROLE_LABEL } from '@/lib/types';

export default function AccountPage() {
  const { user } = useAuth();
  if (!user) return null;
  return (
    <div className="max-w-2xl space-y-6">
      <PageHeader title="Minha conta" description={`${user.name} · ${user.email} · ${ROLE_LABEL[user.role]}`} />
      <NotificationsCard />
      <TwoFactorCard />
      <PasswordCard />
    </div>
  );
}

function NotificationsCard() {
  const { state, prefs, update, enable } = useNotifySettings();
  const [msg, setMsg] = useState('');
  const on = state === 'granted' && prefs.enabled;

  async function test() {
    const shown = await showAlert({ kind: 'message', title: 'Teste do OmniDesk', body: 'Os avisos estão funcionando.', tag: 'teste', conversationId: '' }, { force: true });
    setMsg(shown ? 'Aviso enviado. Se não apareceu, confira o modo "Não perturbe" do computador ou celular.' : 'Não foi possível mostrar o aviso.');
  }

  const status: Record<string, { text: string; color: 'green' | 'yellow' | 'red' | 'gray' }> = {
    granted: prefs.enabled ? { text: 'Ativos', color: 'green' } : { text: 'Pausados', color: 'yellow' },
    default: { text: 'Desativados', color: 'yellow' },
    denied: { text: 'Bloqueados no navegador', color: 'red' },
    insecure: { text: 'Exige HTTPS', color: 'gray' },
    unsupported: { text: 'Navegador sem suporte', color: 'gray' },
  };
  const toggle = (key: 'queue' | 'messages' | 'preview', label: string, hint: string) => (
    <label className="flex items-start gap-3 text-sm">
      <input type="checkbox" className="mt-1" checked={prefs[key]} disabled={!on} onChange={(e) => update({ [key]: e.target.checked })} />
      <span><span className="font-medium">{label}</span><span className="block text-xs text-slate-500">{hint}</span></span>
    </label>
  );

  return (
    <Card className="space-y-4 p-5">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Avisos no navegador</h2>
        <Badge color={status[state].color}>{status[state].text}</Badge>
      </div>
      <p className="text-sm text-slate-600">
        Mostra um aviso do sistema quando chega conversa nova, mesmo com o OmniDesk minimizado ou em outra aba. Vale só para este navegador.
      </p>
      {state === 'default' && <Button onClick={() => void enable()}>Ativar avisos</Button>}
      {state === 'denied' && (
        <p className="text-sm text-slate-600">O navegador está bloqueando os avisos deste site. Clique no cadeado ao lado do endereço, libere &quot;Notificações&quot; e recarregue a página.</p>
      )}
      {state === 'insecure' && <p className="text-sm text-slate-600">Os navegadores só liberam avisos em endereços com HTTPS. Em produção o painel já roda em HTTPS.</p>}
      {state === 'granted' && (
        <div className="space-y-3">
          {toggle('messages', 'Minhas conversas', 'Quando uma conversa é atribuída a você e quando o cliente responde.')}
          {toggle('queue', 'Fila do setor', 'Quando uma conversa nova entra na fila de um setor seu.')}
          {toggle('preview', 'Mostrar o texto da mensagem', 'Desligue se outras pessoas veem a tela do seu computador ou celular.')}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => update({ enabled: !prefs.enabled })}>{prefs.enabled ? 'Pausar avisos' : 'Retomar avisos'}</Button>
            <Button variant="secondary" onClick={() => void test()}>Enviar aviso de teste</Button>
          </div>
          {msg && <p className="text-xs text-slate-500">{msg}</p>}
        </div>
      )}
    </Card>
  );
}

function TwoFactorCard() {
  const { user, reload } = useAuth();
  const [setup, setSetup] = useState<{ qrCode: string; secret: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  async function start() {
    setError('');
    try { setSetup(await api.post('/auth/2fa/setup', { password })); } catch (e) { setError((e as Error).message); }
  }
  async function confirmCode(path: 'enable' | 'disable') {
    setError('');
    try {
      await api.post(`/auth/2fa/${path}`, path === 'disable' ? { code, password } : { code });
      setSetup(null);
      setCode('');
      setPassword('');
      await reload();
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <Card className="space-y-4 p-5">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Verificação em duas etapas (2FA)</h2>
        {user?.totpEnabled ? <Badge color="green">Ativa</Badge> : <Badge color="yellow">Desativada</Badge>}
      </div>
      <p className="text-sm text-slate-600">
        Protege sua conta exigindo um código do aplicativo autenticador (Google Authenticator, Microsoft Authenticator, Authy...) a cada login.
      </p>
      {!user?.totpEnabled && !setup && (
        <div className="flex gap-2">
          <Input className="max-w-52" type="password" autoComplete="current-password" placeholder="Sua senha atual" value={password} onChange={(e) => setPassword(e.target.value)} />
          <Button onClick={start} disabled={!password}>Ativar 2FA</Button>
        </div>
      )}
      {setup && (
        <div className="space-y-3">
          <p className="text-sm">1. Escaneie o QR Code no aplicativo autenticador:</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={setup.qrCode} alt="QR Code para configurar o 2FA" className="h-44 w-44 rounded border border-slate-200" />
          <p className="text-xs text-slate-500">Ou digite a chave manualmente: <code className="rounded bg-slate-100 px-1">{setup.secret}</code></p>
          <p className="text-sm">2. Digite o código gerado:</p>
          <div className="flex gap-2">
            <Input className="max-w-40" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
            <Button onClick={() => confirmCode('enable')} disabled={code.length !== 6}>Confirmar</Button>
          </div>
        </div>
      )}
      {user?.totpEnabled && (
        <div className="flex gap-2">
 <Input className="max-w-44" type="password" autoComplete="current-password" placeholder="Sua senha atual" value={password} onChange={(e) => setPassword(e.target.value)} />
          <Input className="max-w-52" placeholder="Código atual para desativar" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          <Button variant="danger" onClick={() => confirmCode('disable')} disabled={code.length !== 6 || !password}>Desativar 2FA</Button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

function PasswordCard() {
  const { logout } = useAuth();
  const router = useRouter();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (form.newPassword !== form.confirm) { setError('As senhas não conferem'); return; }
    try {
      await api.post('/auth/password', { currentPassword: form.currentPassword, newPassword: form.newPassword });
      alert('Senha alterada. Por segurança, todas as sessões foram encerradas. Entre novamente.');
      await logout();
      router.replace('/login');
    } catch (err) { setError((err as Error).message); }
  }

  return (
    <Card className="p-5">
      <h2 className="mb-4 font-semibold">Alterar senha</h2>
      <form onSubmit={submit} className="space-y-3">
        <Field label="Senha atual"><Input type="password" autoComplete="current-password" required value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} /></Field>
        <Field label="Nova senha" hint="Mínimo de 10 caracteres, com maiúscula, minúscula e número.">
          <Input type="password" autoComplete="new-password" required value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} />
        </Field>
        <Field label="Confirmar nova senha"><Input type="password" autoComplete="new-password" required value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></Field>
        <ErrorText>{error}</ErrorText>
        <Button type="submit">Alterar senha</Button>
      </form>
    </Card>
  );
}
