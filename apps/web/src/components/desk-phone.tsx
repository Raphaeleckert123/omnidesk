'use client';

// Telefone de mesa ou ATA: o atendente gera o acesso, configura o aparelho e escolhe onde o ramal toca.
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { usePhone } from '@/lib/phone';
import { Button, cx, ErrorText } from './ui';

interface Device { available: boolean; device: 'web' | 'desk'; configured: boolean; online: boolean; username: string; server: string; lockedTo: string }
interface Secret { server: string; username: string; password: string }

export function DeskPhoneSettings() {
  const phone = usePhone()!;
  const { user } = useAuth();
  const [d, setD] = useState<Device | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => { void api.get<Device>('/voice/device').then(setD).catch(() => setD(null)); }, []);
  useEffect(() => {
    load();
    // Enquanto a aba está aberta, atualiza o "conectado" (o aparelho leva alguns segundos para registrar).
    const t = window.setInterval(load, 5_000);
    return () => window.clearInterval(t);
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); }
    load();
    setBusy(false);
  };

  if (!d) return null;
  if (!d.available) {
    return user?.role === 'admin'
      ? <p className="rounded-lg bg-slate-50 p-2 text-[11px] text-slate-500">Telefone de mesa ou ATA: para usar, informe no servidor a rede dos aparelhos (<code>VOIP_DEVICE_NETS</code>). O passo a passo está no guia de instalação.</p>
      : null;
  }

  const generate = () => {
    if (d.configured && !confirm('Gerar outra senha? O aparelho configurado para de funcionar até receber a nova.')) return;
    void run(async () => setSecret(await api.post<Secret>('/voice/device')));
  };
  const option = (value: 'web' | 'desk', label: string) => (
    <button type="button" role="radio" aria-checked={d.device === value} disabled={busy || (value === 'desk' && !d.configured)}
      onClick={() => d.device !== value && void run(() => phone.switchDevice(value))}
      className={cx('flex-1 rounded-md py-1 transition disabled:opacity-50', d.device === value ? 'bg-white font-medium text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
      {label}
    </button>
  );

  return (
    <div className="space-y-2 border-b border-slate-100 pb-3 text-xs">
      <div className="font-medium text-slate-700">Onde o ramal toca</div>
      <div className="flex gap-1 rounded-lg bg-slate-100 p-0.5" role="radiogroup" aria-label="Onde o ramal toca">
        {option('web', 'Neste navegador')}
        {option('desk', 'Telefone de mesa')}
      </div>
      <ErrorText>{error}</ErrorText>
      {d.configured && (
        <div className="flex items-center gap-1.5 text-slate-600">
          <span className={cx('h-2 w-2 rounded-full', d.online ? 'bg-emerald-500' : 'bg-slate-300')} />
          {d.online ? 'Aparelho conectado' : 'Aparelho ainda não conectou'}
        </div>
      )}
      {d.lockedTo && <p className="rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600">Ramal travado no endereço {d.lockedTo}{d.online ? '.' : ': de outro lugar ele não conecta. Quem destrava é o administrador, em Telefonia.'}</p>}
      {secret && (
        <dl className="space-y-1 rounded-lg bg-amber-50 p-2 text-amber-950">
          {([['Servidor SIP', secret.server || 'IP do servidor na sua rede'], ['Usuário e autenticação', secret.username], ['Senha', secret.password]] as const).map(([k, v]) => (
            <div key={k}>
              <dt className="text-[11px] text-amber-800">{k}</dt>
              <dd className="select-all break-all font-mono">{v}</dd>
            </div>
          ))}
          <p className="pt-1 text-[11px]">No aparelho: transporte UDP, porta 5060, áudio G.711 ou G.722. A senha só aparece agora.</p>
        </dl>
      )}
      <div className="flex gap-1.5">
        <Button variant="secondary" className="flex-1 py-1 text-xs" disabled={busy} onClick={generate}>{d.configured ? 'Gerar nova senha' : 'Configurar um aparelho'}</Button>
        {d.configured && (
          <Button variant="ghost" className="py-1 text-xs" disabled={busy}
            onClick={() => { if (confirm('Remover o acesso do aparelho?')) { setSecret(null); void run(async () => { await api.del('/voice/device'); await phone.switchDevice('web'); }); } }}>Remover</Button>
        )}
      </div>
    </div>
  );
}
