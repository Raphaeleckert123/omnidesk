'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { loadFacebookSdk, startWhatsAppSignup, type SignupConfig } from '@/lib/meta-signup';
import type { Department } from '@/lib/types';

interface Channel {
  id: string; type: 'webchat' | 'whatsapp'; name: string; active: boolean; publicKey: string;
  settings: {
    greeting?: string; departmentMenu?: boolean; defaultDepartmentId?: string | null; phoneNumberId?: string; wabaId?: string; color?: string; flowId?: string | null;
    onboarding?: 'manual' | 'embedded'; displayPhone?: string; setupPending?: ('register' | 'subscribe')[];
  };
  embedSnippet?: string; webhookUrl?: string; verifyToken?: string; hasAccessToken?: boolean; hasAppSecret?: boolean;
}

interface Form {
  id?: string; type: Channel['type']; name: string; active: boolean;
  greeting: string; departmentMenu: boolean; defaultDepartmentId: string; color: string; phoneNumberId: string; wabaId: string; flowId: string;
  accessToken: string; appSecret: string;
}

export default function ChannelsPage() {
  const [items, setItems] = useState<Channel[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [flows, setFlows] = useState<{ id: string; name: string; publishedAt: string | null }[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');
  const [signup, setSignup] = useState<SignupConfig>({ enabled: false });
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState<{ name: string; warnings: string[] } | { error: string } | null>(null);

  useEffect(() => {
    api.get<SignupConfig>('/channels/whatsapp/signup-config').then((cfg) => {
      setSignup(cfg);
      // Carrega o Facebook antes do clique: a janela da Meta só abre se for chamada direto no clique.
      if (cfg.enabled) loadFacebookSdk(cfg).catch(() => {});
    }).catch(() => {});
  }, []);

  function connectWhatsApp() {
    const fb = window.FB;
    if (!fb) {
      setResult({ error: 'O Facebook ainda está carregando ou foi bloqueado pela rede. Aguarde alguns segundos e tente de novo.' });
      loadFacebookSdk(signup).catch((e: Error) => setResult({ error: e.message }));
      return;
    }
    setConnecting(true);
    startWhatsAppSignup(fb, signup)
      .then((r) => api.post<{ channel: Channel; warnings: string[] }>('/channels/whatsapp/embedded-signup', r))
      .then(({ channel, warnings }) => { setResult({ name: channel.name, warnings }); load(); })
      .catch((e: Error) => setResult({ error: e.message }))
      .finally(() => setConnecting(false));
  }

  const load = useCallback(() => {
    api.get<Channel[]>('/channels').then(setItems).catch(() => {});
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<{ id: string; name: string; publishedAt: string | null }[]>('/flows').then(setFlows).catch(() => {});
  }, []);
  useEffect(load, [load]);

  function edit(c?: Channel, type: Channel['type'] = 'webchat') {
    setError('');
    setForm({
      id: c?.id, type: c?.type ?? type, name: c?.name ?? '', active: c?.active ?? true,
      greeting: c?.settings.greeting ?? '', departmentMenu: c?.settings.departmentMenu ?? true,
      defaultDepartmentId: c?.settings.defaultDepartmentId ?? '', color: c?.settings.color ?? '#4f46e5',
      phoneNumberId: c?.settings.phoneNumberId ?? '', wabaId: c?.settings.wabaId ?? '', flowId: c?.settings.flowId ?? '', accessToken: '', appSecret: '',
    });
  }

  async function save() {
    if (!form) return;
    setError('');
    const settings = {
      greeting: form.greeting, departmentMenu: form.departmentMenu, defaultDepartmentId: form.defaultDepartmentId || null, flowId: form.flowId || null,
      ...(form.type === 'webchat' ? { color: form.color } : { phoneNumberId: form.phoneNumberId, wabaId: form.wabaId }),
    };
    const secrets = form.type === 'whatsapp' && (form.accessToken || form.appSecret)
      ? { ...(form.accessToken ? { accessToken: form.accessToken } : {}), ...(form.appSecret ? { appSecret: form.appSecret } : {}) }
      : undefined;
    try {
      if (form.id) await api.patch(`/channels/${form.id}`, { name: form.name, active: form.active, settings, ...(secrets ? { secrets } : {}) });
      else await api.post('/channels', { type: form.type, name: form.name, settings, ...(secrets ? { secrets } : {}) });
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="max-w-4xl">
      <PageHeader title="Canais" description="Por onde seus clientes falam com a empresa."
        actions={<>
          {signup.enabled && <Button onClick={connectWhatsApp} disabled={connecting}>{connecting ? 'Conectando...' : 'Conectar WhatsApp'}</Button>}
          <Button variant="secondary" onClick={() => edit(undefined, 'whatsapp')}>{signup.enabled ? 'WhatsApp manual' : '+ WhatsApp'}</Button>
          <Button variant={signup.enabled ? 'secondary' : 'primary'} onClick={() => edit(undefined, 'webchat')}>+ Webchat</Button>
        </>} />
      {signup.enabled && items.every((c) => c.type !== 'whatsapp') && (
        <Card className="mb-4 p-4 text-sm text-slate-600">
          <b>Conectar WhatsApp</b> abre a janela da Meta: entre com o Facebook da empresa, escolha (ou crie) a conta do WhatsApp Business e o número, e pronto. Não precisa copiar tokens nem configurar webhook.
        </Card>
      )}
      <div className="space-y-4">
        {items.map((c) => (
          <Card key={c.id} className="space-y-3 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="font-medium">{c.name}</span>
                <Badge color="blue">{c.type === 'whatsapp' ? 'WhatsApp' : 'Webchat'}</Badge>
                {!c.active && <Badge color="red">Inativo</Badge>}
                {c.settings.flowId ? <Badge color="purple">Fluxo: {flows.find((f) => f.id === c.settings.flowId)?.name ?? '...'}</Badge>
                  : c.settings.departmentMenu && <Badge color="purple">Menu de setores</Badge>}
              </div>
              <Button variant="ghost" onClick={() => edit(c)}>Editar</Button>
            </div>
            {c.embedSnippet && (
              <div className="space-y-2">
                <p className="text-xs text-slate-500">Cole este código antes de &lt;/body&gt; no site:</p>
                <pre className="overflow-x-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">{c.embedSnippet}</pre>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={() => navigator.clipboard.writeText(c.embedSnippet!)}>Copiar código</Button>
                  <a className="inline-flex items-center rounded-lg px-3 text-sm text-brand-600 hover:underline" target="_blank" rel="noreferrer"
                    href={`${process.env.NEXT_PUBLIC_WS_URL ?? 'http://localhost:3001'}/demo.html?channel=${c.publicKey}`}>Abrir página de teste ↗</a>
                </div>
              </div>
            )}
            {c.type === 'whatsapp' && c.settings.onboarding === 'embedded' && (
              <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div>Conectado pelo Facebook{c.settings.displayPhone ? ` · ${c.settings.displayPhone}` : ''} · ID do número {c.settings.phoneNumberId}</div>
                {c.settings.setupPending?.length ? <PendingSetup channel={c} onDone={load} /> : <div className="text-emerald-700">Recebendo e enviando mensagens ✓</div>}
              </div>
            )}
            {c.type === 'whatsapp' && c.settings.onboarding !== 'embedded' && (
              <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div><b>URL do webhook:</b> <code>{c.webhookUrl}</code></div>
                <div><b>Token de verificação:</b> <code>{c.verifyToken}</code></div>
                <div><b>Phone number ID:</b> {c.settings.phoneNumberId || <span className="text-red-600">não configurado</span>}</div>
                <div><b>Access token:</b> {c.hasAccessToken ? 'configurado ✓' : <span className="text-red-600">não configurado</span>}
                  {' · '}<b>App secret:</b> {c.hasAppSecret ? 'configurado ✓' : <span className="text-red-600">não configurado</span>}</div>
              </div>
            )}
          </Card>
        ))}
        {items.length === 0 && <p className="text-sm text-slate-500">Nenhum canal ainda.</p>}
      </div>

      {result && (
        <Modal open title={'error' in result ? 'Não foi possível conectar' : 'WhatsApp conectado'} onClose={() => setResult(null)}
          footer={<Button onClick={() => setResult(null)}>Fechar</Button>}>
          {'error' in result ? <ErrorText>{result.error}</ErrorText> : (
            <div className="space-y-2 text-sm">
              <p>O canal <b>{result.name}</b> foi criado.{result.warnings.length ? ' Falta uma etapa:' : ' Já pode receber e enviar mensagens.'}</p>
              {result.warnings.map((w) => <p key={w} className="rounded-lg bg-amber-50 p-2 text-amber-800">{w}</p>)}
              {!result.warnings.length && <p className="text-slate-500">Edite o canal para escolher o fluxo ou o menu de setores.</p>}
            </div>
          )}
        </Modal>
      )}

      {form && (
        <Modal open title={`${form.id ? 'Editar' : 'Novo'} canal ${form.type === 'whatsapp' ? 'WhatsApp' : 'Webchat'}`} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Atendimento automático" hint="Fluxos são criados em “Fluxos (chatbot/URA)”. Só aparecem os já publicados.">
            <Select value={form.flowId} onChange={(e) => setForm({ ...form, flowId: e.target.value })}>
              <option value="">Menu simples de setores</option>
              {flows.filter((f) => f.publishedAt).map((f) => <option key={f.id} value={f.id}>Fluxo: {f.name}</option>)}
            </Select>
          </Field>
          {!form.flowId && <>
          <Field label="Mensagem de boas-vindas"><Textarea rows={2} value={form.greeting} onChange={(e) => setForm({ ...form, greeting: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.departmentMenu} onChange={(e) => setForm({ ...form, departmentMenu: e.target.checked })} />
            Perguntar ao cliente qual setor deseja (menu numerado)
          </label>
          {!form.departmentMenu && (
            <Field label="Setor padrão">
              <Select value={form.defaultDepartmentId} onChange={(e) => setForm({ ...form, defaultDepartmentId: e.target.value })}>
                <option value="">Primeiro setor da lista</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            </Field>
          )}
          </>}
          {form.type === 'webchat' && (
            <Field label="Cor do widget"><Input type="color" className="h-10 w-20 p-1" value={form.color} onChange={(e) => setForm({ ...form, color: e.target.value })} /></Field>
          )}
          {form.type === 'whatsapp' && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Phone number ID"><Input value={form.phoneNumberId} onChange={(e) => setForm({ ...form, phoneNumberId: e.target.value })} /></Field>
                <Field label="WABA ID" hint="Para listar templates"><Input value={form.wabaId} onChange={(e) => setForm({ ...form, wabaId: e.target.value })} /></Field>
              </div>
              <Field label="Access token" hint={form.id ? 'Deixe em branco para manter o atual.' : 'Token permanente de usuário do sistema da Meta.'}>
                <Input type="password" autoComplete="off" value={form.accessToken} onChange={(e) => setForm({ ...form, accessToken: e.target.value })} />
              </Field>
              <Field label="App secret" hint="Usado para validar a assinatura dos webhooks.">
                <Input type="password" autoComplete="off" value={form.appSecret} onChange={(e) => setForm({ ...form, appSecret: e.target.value })} />
              </Field>
            </>
          )}
          {form.id && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Canal ativo
            </label>
          )}
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}

/** Etapa da conexão rápida que falhou: normalmente o número já tinha PIN de confirmação em duas etapas. */
function PendingSetup({ channel, onDone }: { channel: Channel; onDone: () => void }) {
  const [pin, setPin] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const needsPin = channel.settings.setupPending?.includes('register');

  async function retry() {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.post<{ warnings: string[] }>(`/channels/${channel.id}/whatsapp/retry-setup`, pin ? { pin } : {});
      if (r.warnings.length) setMsg(r.warnings.join(' ')); else onDone();
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-2 rounded-lg bg-amber-50 p-2 text-amber-800">
      <div>
        {needsPin ? 'Falta ativar o número na Meta. Se ele já tinha PIN de confirmação em duas etapas, informe o PIN.' : 'Falta ligar o recebimento de mensagens (webhook).'}
      </div>
      <div className="flex gap-2">
        {needsPin && <Input className="max-w-32 bg-white" inputMode="numeric" maxLength={6} placeholder="PIN (6 dígitos)" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />}
        <Button variant="secondary" onClick={retry} disabled={busy || (pin.length > 0 && pin.length !== 6)}>{busy ? 'Tentando...' : 'Tentar de novo'}</Button>
      </div>
      {msg && <div>{msg}</div>}
    </div>
  );
}
