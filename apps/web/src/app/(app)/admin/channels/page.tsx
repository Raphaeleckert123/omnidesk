'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ChannelAiFields, cleanChannelAi, DEFAULT_CHANNEL_AI, type ChannelAi } from '@/components/channel-ai';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { FloodGuardCard } from '@/components/flood-guard';
import { IncidentCard } from '@/components/incident';
import { InboundGuardCard } from '@/components/inbound-guard';
import { api } from '@/lib/api';
import { apiOrigin } from '@/lib/origin';
import { loadFacebookSdk, openedOnChannels, startWhatsAppSignup, type SignupConfig } from '@/lib/meta-signup';
import type { Department } from '@/lib/types';

type Kind = 'webchat' | 'whatsapp' | 'telegram' | 'instagram' | 'messenger' | 'email';
interface EmailCfg {
  address: string; fromName: string; username: string; imapHost: string; imapPort: string; imapSecure: boolean; folder: string;
  smtpHost: string; smtpPort: string; smtpSecurity: 'tls' | 'starttls' | 'none'; allowSelfSigned: boolean;
}
interface Channel {
  id: string; type: Kind | 'voice'; name: string; active: boolean; publicKey: string;
  settings: {
    greeting?: string; departmentMenu?: boolean; defaultDepartmentId?: string | null; phoneNumberId?: string; wabaId?: string; color?: string; flowId?: string | null; ai?: ChannelAi;
    onboarding?: 'manual' | 'embedded'; displayPhone?: string; setupPending?: ('register' | 'subscribe')[];
    pageId?: string; igAccountId?: string; botUsername?: string; email?: Partial<Omit<EmailCfg, 'imapPort' | 'smtpPort'>> & { imapPort?: number; smtpPort?: number };
  };
  embedSnippet?: string; webhookUrl?: string; verifyToken?: string; hasAccessToken?: boolean; hasAppSecret?: boolean; hasBotToken?: boolean; hasPassword?: boolean;
}

interface Form {
  id?: string; type: Kind; name: string; active: boolean;
  greeting: string; departmentMenu: boolean; defaultDepartmentId: string; color: string; phoneNumberId: string; wabaId: string; flowId: string; ai: ChannelAi;
  accessToken: string; appSecret: string; pageId: string; igAccountId: string; botToken: string; password: string; email: EmailCfg;
}

const KINDS: { type: Kind; label: string; hint: string }[] = [
  { type: 'whatsapp', label: 'WhatsApp', hint: 'API oficial (Cloud API da Meta)' },
  { type: 'telegram', label: 'Telegram', hint: 'Bot criado no @BotFather' },
  { type: 'instagram', label: 'Instagram', hint: 'Mensagens do Direct (conta profissional)' },
  { type: 'messenger', label: 'Messenger', hint: 'Mensagens da página do Facebook' },
  { type: 'email', label: 'E-mail', hint: 'Qualquer caixa com IMAP e SMTP' },
  { type: 'webchat', label: 'Webchat', hint: 'Chat no seu site' },
];
const LABEL = Object.fromEntries(KINDS.map((k) => [k.type, k.label])) as Record<Kind, string>;
const EMAIL_DEFAULT: EmailCfg = { address: '', fromName: '', username: '', imapHost: '', imapPort: '', imapSecure: true, folder: '', smtpHost: '', smtpPort: '', smtpSecurity: 'tls', allowSelfSigned: false };
const isMeta = (t: string) => t === 'whatsapp' || t === 'instagram' || t === 'messenger';

export default function ChannelsPage() {
  const [items, setItems] = useState<Channel[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [flows, setFlows] = useState<{ id: string; name: string; publishedAt: string | null }[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');
  const [picker, setPicker] = useState(false);
  const [notice, setNotice] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  const [signup, setSignup] = useState<SignupConfig>({ enabled: false });
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState<{ name: string; warnings: string[] } | { error: string } | null>(null);

  useEffect(() => {
    api.get<SignupConfig>('/channels/whatsapp/signup-config').then((cfg) => {
      setSignup(cfg);
      // Carrega o Facebook antes do clique: a janela da Meta só abre se for chamada direto no clique.
      if (cfg.enabled && openedOnChannels()) loadFacebookSdk(cfg).catch(() => {});
    }).catch(() => {});
  }, []);

  const load = useCallback(() => {
    api.get<Channel[]>('/channels').then((all) => setItems(all.filter((c) => c.type !== 'voice'))).catch(() => {});
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<{ id: string; name: string; publishedAt: string | null }[]>('/flows').then(setFlows).catch(() => {});
  }, []);
  useEffect(load, [load]);

  function edit(c?: Channel, type: Kind = 'webchat') {
    setError('');
    setPicker(false);
    const e = c?.settings.email;
    setForm({
      id: c?.id, type: (c?.type as Kind) ?? type, name: c?.name ?? '', active: c?.active ?? true,
      pageId: c?.settings.pageId ?? '', igAccountId: c?.settings.igAccountId ?? '', botToken: '', password: '',
      email: e ? { ...EMAIL_DEFAULT, ...e, imapPort: e.imapPort ? String(e.imapPort) : '', smtpPort: e.smtpPort ? String(e.smtpPort) : '' } as EmailCfg : EMAIL_DEFAULT,
      greeting: c?.settings.greeting ?? '', departmentMenu: c?.settings.departmentMenu ?? true,
      defaultDepartmentId: c?.settings.defaultDepartmentId ?? '', color: c?.settings.color ?? '#4f46e5',
      phoneNumberId: c?.settings.phoneNumberId ?? '', wabaId: c?.settings.wabaId ?? '', flowId: c?.settings.flowId ?? '', accessToken: '', appSecret: '',
      ai: c?.settings.ai ?? DEFAULT_CHANNEL_AI,
    });
  }

  async function save() {
    if (!form) return;
    setError('');
    const settings = {
      greeting: form.greeting, departmentMenu: form.departmentMenu, defaultDepartmentId: form.defaultDepartmentId || null, flowId: form.flowId || null,
      ai: cleanChannelAi({ ...form.ai, autoReply: !form.flowId && form.ai.mode === 'custom' && !!form.ai.autoReply }),
      ...(form.type === 'webchat' ? { color: form.color } : {}),
      ...(form.type === 'whatsapp' ? { phoneNumberId: form.phoneNumberId, wabaId: form.wabaId } : {}),
      ...(form.type === 'messenger' ? { pageId: form.pageId } : {}),
      ...(form.type === 'instagram' ? { igAccountId: form.igAccountId } : {}),
      ...(form.type === 'email' ? { email: {
        ...form.email, imapPort: form.email.imapPort ? Number(form.email.imapPort) : undefined, smtpPort: form.email.smtpPort ? Number(form.email.smtpPort) : undefined,
        fromName: form.email.fromName || undefined, username: form.email.username || undefined, folder: form.email.folder || undefined,
      } } : {}),
    };
    const raw: Record<string, string> = isMeta(form.type) ? { accessToken: form.accessToken, appSecret: form.appSecret }
      : form.type === 'telegram' ? { botToken: form.botToken.trim() } : form.type === 'email' ? { password: form.password } : {};
    const secrets = Object.fromEntries(Object.entries(raw).filter(([, v]) => v));
    const body = { name: form.name, settings, ...(Object.keys(secrets).length ? { secrets } : {}) };
    try {
      const saved = form.id
        ? await api.patch<Channel & { webhookError?: string | null }>(`/channels/${form.id}`, { ...body, active: form.active })
        : await api.post<Channel & { webhookError?: string | null }>('/channels', { type: form.type, ...body });
      if (saved.webhookError) setNotice({ id: saved.id, ok: false, text: saved.webhookError });
      else if (saved.webhookError === null) setNotice({ id: saved.id, ok: true, text: `Bot @${saved.settings.botUsername} conectado: o Telegram já entrega as mensagens aqui.` });
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  function connectWhatsApp() {
    // O navegador só deixa falar com o Facebook quando a página de canais foi aberta direto (regras de segurança
    // próprias dela). Quem chegou pelo menu recarrega uma vez e clica de novo.
    if (!openedOnChannels()) {
      if (confirm('A página vai recarregar para abrir a janela da Meta (uma ligação em andamento seria encerrada). Depois clique em "Conectar WhatsApp" de novo.')) window.location.assign('/admin/channels');
      return;
    }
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

  async function test(c: Channel) {
    setNotice({ id: c.id, ok: true, text: 'Testando...' });
    try {
      const r = await api.post<{ ok: boolean; imap?: string | null; smtp?: string | null; error?: string | null }>(`/channels/${c.id}/test`);
      const text = r.ok ? (c.type === 'email' ? 'Conexão IMAP e SMTP funcionando.' : 'Webhook do Telegram configurado.')
        : c.type === 'email' ? [r.imap && `IMAP: ${r.imap}`, r.smtp && `SMTP: ${r.smtp}`].filter(Boolean).join(' · ') : (r.error ?? 'Falhou');
      setNotice({ id: c.id, ok: r.ok, text });
    } catch (e) { setNotice({ id: c.id, ok: false, text: (e as Error).message }); }
  }

  return (
    <div className="max-w-4xl">
      <PageHeader title="Canais" description="Por onde seus clientes falam com a empresa."
        actions={<>
          {signup.enabled && <Button onClick={connectWhatsApp} disabled={connecting}>{connecting ? 'Conectando...' : 'Conectar WhatsApp'}</Button>}
          <Button variant={signup.enabled ? 'secondary' : 'primary'} onClick={() => setPicker(true)}>+ Novo canal</Button>
        </>} />
      <IncidentCard isAdmin />
      <FloodGuardCard />
      <InboundGuardCard />
      <div className="space-y-4">
        {items.map((c) => (
          <Card key={c.id} className="space-y-3 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="font-medium">{c.name}</span>
                <Badge color="blue">{LABEL[c.type as Kind] ?? c.type}</Badge>
                {!c.active && <Badge color="red">Inativo</Badge>}
                {c.settings.flowId ? <Badge color="purple">Fluxo: {flows.find((f) => f.id === c.settings.flowId)?.name ?? '...'}</Badge>
                  : c.settings.ai?.mode === 'custom' && c.settings.ai.autoReply ? <Badge color="purple">IA atende primeiro</Badge>
                  : c.settings.departmentMenu && <Badge color="purple">Menu de setores</Badge>}
                {c.settings.ai?.mode === 'off' && <Badge color="gray">IA desligada</Badge>}
                {c.settings.ai?.mode === 'custom' && <Badge color="green">IA: {c.settings.ai.assistantName || 'personalizada'}</Badge>}
              </div>
              <div className="flex gap-1">
                {(c.type === 'email' || c.type === 'telegram') && <Button variant="secondary" onClick={() => test(c)}>{c.type === 'email' ? 'Testar conexão' : 'Reconectar bot'}</Button>}
                <Button variant="ghost" onClick={() => edit(c)}>Editar</Button>
              </div>
            </div>
            {c.embedSnippet && (
              <div className="space-y-2">
                <p className="text-xs text-slate-500">Cole este código antes de &lt;/body&gt; no site:</p>
                <pre className="overflow-x-auto rounded-lg bg-[#0b1220] p-3 text-xs text-[#e5ecf6]">{c.embedSnippet}</pre>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={() => navigator.clipboard.writeText(c.embedSnippet!)}>Copiar código</Button>
                  <a className="inline-flex items-center rounded-lg px-3 text-sm text-brand-600 hover:underline" target="_blank" rel="noreferrer"
                    href={`${apiOrigin()}/demo.html?channel=${c.publicKey}`}>Abrir página de teste ↗</a>
                  <a className="inline-flex items-center rounded-lg px-3 text-sm text-brand-600 hover:underline" target="_blank" rel="noreferrer"
                    href={`${apiOrigin()}/chat.html?channel=${c.publicKey}`}>Abrir chat em tela cheia ↗</a>
                </div>
              </div>
            )}
            {notice?.id === c.id && (
              <p className={`rounded-lg px-3 py-2 text-sm ${notice.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-700'}`}>{notice.text}</p>
            )}
            {c.type === 'telegram' && (
              <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div><b>Bot:</b> {c.settings.botUsername ? <a className="text-brand-600 hover:underline" href={`https://t.me/${c.settings.botUsername}`} target="_blank" rel="noreferrer">@{c.settings.botUsername} ↗</a> : <span className="text-red-600">token não configurado</span>}</div>
                <div><b>Webhook:</b> <code>{c.webhookUrl}</code> <span className="text-slate-400">(configurado sozinho; precisa ser https e acessível pela internet)</span></div>
              </div>
            )}
            {c.type === 'email' && (
              <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div><b>Caixa:</b> {c.settings.email?.address}</div>
                <div><b>Recebe por:</b> {c.settings.email?.imapHost}:{c.settings.email?.imapPort ?? (c.settings.email?.imapSecure === false ? 143 : 993)}
                  {' · '}<b>Envia por:</b> {c.settings.email?.smtpHost}:{c.settings.email?.smtpPort ?? (c.settings.email?.smtpSecurity === 'tls' || !c.settings.email?.smtpSecurity ? 465 : 587)}
                  {' · '}<b>Senha:</b> {c.hasPassword ? 'configurada ✓' : <span className="text-red-600">não configurada</span>}</div>
              </div>
            )}
            {c.type === 'whatsapp' && <WhatsAppCalling channelId={c.id} />}
            {c.type === 'whatsapp' && c.settings.onboarding === 'embedded' && (
              <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div>Conectado pelo Facebook{c.settings.displayPhone ? ` · ${c.settings.displayPhone}` : ''} · ID do número {c.settings.phoneNumberId}</div>
                {c.settings.setupPending?.length ? <PendingSetup channel={c} onDone={load} /> : <div className="text-emerald-700">Recebendo e enviando mensagens ✓</div>}
              </div>
            )}
            {isMeta(c.type) && c.settings.onboarding !== 'embedded' && (
              <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                <div><b>URL do webhook:</b> <code>{c.webhookUrl}</code></div>
                <div><b>Token de verificação:</b> <code>{c.verifyToken}</code></div>
                {c.type === 'whatsapp' && <div><b>Phone number ID:</b> {c.settings.phoneNumberId || <span className="text-red-600">não configurado</span>}</div>}
                {c.type === 'messenger' && <div><b>ID da página:</b> {c.settings.pageId || <span className="text-slate-400">qualquer página do app</span>}</div>}
                {c.type === 'instagram' && <div><b>ID da conta do Instagram:</b> {c.settings.igAccountId || <span className="text-slate-400">qualquer conta do app</span>}</div>}
                <div><b>Access token:</b> {c.hasAccessToken ? 'configurado ✓' : <span className="text-red-600">não configurado</span>}
                  {' · '}<b>App secret:</b> {c.hasAppSecret ? 'configurado ✓' : <span className="text-red-600">não configurado</span>}</div>
              </div>
            )}
          </Card>
        ))}
        {items.length === 0 && <p className="text-sm text-slate-500">Nenhum canal ainda.</p>}
        <p className="text-sm text-slate-500">Linhas de telefone (PABX) ficam em <Link href="/admin/voice" className="text-brand-600 hover:underline">Telefonia (PABX)</Link>.</p>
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
        <Modal open wide title={`${form.id ? 'Editar' : 'Novo'} canal ${LABEL[form.type]}`} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          {form.type === 'telegram' && (
            <Field label="Token do bot" hint={form.id ? 'Deixe em branco para manter o atual.' : 'No Telegram, fale com o @BotFather, use /newbot e cole aqui o token que ele mostrar. O OmniDesk configura o resto.'}>
              <Input type="password" autoComplete="off" placeholder="123456789:AA..." value={form.botToken} onChange={(e) => setForm({ ...form, botToken: e.target.value })} />
            </Field>
          )}
          {form.type === 'email' && <EmailFields form={form} setForm={setForm} />}
          {isMeta(form.type) && (
            <>
              {form.type === 'whatsapp' && (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Phone number ID"><Input value={form.phoneNumberId} onChange={(e) => setForm({ ...form, phoneNumberId: e.target.value })} /></Field>
                  <Field label="WABA ID" hint="Para listar templates"><Input value={form.wabaId} onChange={(e) => setForm({ ...form, wabaId: e.target.value })} /></Field>
                </div>
              )}
              {form.type === 'messenger' && (
                <Field label="ID da página do Facebook (opcional)" hint="Com ele, só mensagens desta página entram neste canal.">
                  <Input value={form.pageId} onChange={(e) => setForm({ ...form, pageId: e.target.value })} />
                </Field>
              )}
              {form.type === 'instagram' && (
                <Field label="ID da conta profissional do Instagram (opcional)" hint="Com ele, só mensagens desta conta entram neste canal. A conta precisa estar ligada a uma página do Facebook.">
                  <Input value={form.igAccountId} onChange={(e) => setForm({ ...form, igAccountId: e.target.value })} />
                </Field>
              )}
              <Field label={form.type === 'whatsapp' ? 'Access token' : 'Token de acesso da página'} hint={form.id ? 'Deixe em branco para manter o atual.' : form.type === 'whatsapp' ? 'Token permanente de usuário do sistema da Meta.' : 'Token da página com as permissões de mensagens (pages_messaging' + (form.type === 'instagram' ? ', instagram_manage_messages' : '') + ').'}>
                <Input type="password" autoComplete="off" value={form.accessToken} onChange={(e) => setForm({ ...form, accessToken: e.target.value })} />
              </Field>
              <Field label="App secret" hint="Usado para validar a assinatura dos webhooks.">
                <Input type="password" autoComplete="off" value={form.appSecret} onChange={(e) => setForm({ ...form, appSecret: e.target.value })} />
              </Field>
            </>
          )}
          <Field label="URA / atendimento automático deste canal" hint="Fluxos são criados em “Fluxos (chatbot/URA)”. Só aparecem os já publicados.">
            <Select value={form.flowId || (form.ai.mode === 'custom' && form.ai.autoReply ? '__ai__' : '')} onChange={(e) => {
              const v = e.target.value;
              if (v === '__ai__') setForm({ ...form, flowId: '', ai: { ...form.ai, mode: 'custom', autoReply: true } });
              else setForm({ ...form, flowId: v, ai: { ...form.ai, autoReply: false } });
            }}>
              <option value="">Menu simples de setores</option>
              <option value="__ai__">Assistente de IA atende primeiro</option>
              {flows.filter((f) => f.publishedAt).map((f) => <option key={f.id} value={f.id}>Fluxo: {f.name}</option>)}
            </Select>
          </Field>
          {!form.flowId && <>
          {!(form.ai.mode === 'custom' && form.ai.autoReply) && (
            <Field label="Mensagem de boas-vindas"><Textarea rows={2} value={form.greeting} onChange={(e) => setForm({ ...form, greeting: e.target.value })} /></Field>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.departmentMenu} onChange={(e) => setForm({ ...form, departmentMenu: e.target.checked })} />
            {form.ai.mode === 'custom' && form.ai.autoReply ? 'Quando a IA chamar um humano, perguntar qual setor (menu numerado)' : 'Perguntar ao cliente qual setor deseja (menu numerado)'}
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
          <ChannelAiFields value={form.ai} channelId={form.id} onChange={(ai) => setForm({ ...form, ai })} />
          {form.type === 'webchat' && (
            <Field label="Cor do widget"><Input type="color" className="h-10 w-20 p-1" value={form.color} onChange={(e) => setForm({ ...form, color: e.target.value })} /></Field>
          )}
          {form.id && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Canal ativo
            </label>
          )}
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
      {picker && (
        <Modal open title="Novo canal" onClose={() => setPicker(false)}>
          <div className="grid gap-2 sm:grid-cols-2">
            {KINDS.map((k) => (
              <button key={k.type} onClick={() => edit(undefined, k.type)}
                className="rounded-lg border border-slate-200 p-3 text-left transition hover:border-brand-400 hover:bg-brand-50">
                <div className="font-medium">{k.label}</div>
                <div className="text-xs text-slate-500">{k.hint}</div>
              </button>
            ))}
          </div>
          <p className="text-xs text-slate-500">Telefone (PABX) fica em <Link href="/admin/voice" className="text-brand-600 hover:underline">Telefonia (PABX)</Link>.</p>
        </Modal>
      )}
    </div>
  );
}

function EmailFields({ form, setForm }: { form: Form; setForm: (f: Form) => void }) {
  const e = form.email;
  const set = (patch: Partial<EmailCfg>) => setForm({ ...form, email: { ...e, ...patch } });
  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="E-mail da caixa de atendimento"><Input type="email" placeholder="atendimento@suaempresa.com.br" value={e.address} onChange={(ev) => set({ address: ev.target.value })} /></Field>
        <Field label="Nome do remetente (opcional)"><Input placeholder={form.name || 'Nome da empresa'} value={e.fromName} onChange={(ev) => set({ fromName: ev.target.value })} /></Field>
        <Field label="Usuário (se diferente do e-mail)"><Input autoComplete="off" value={e.username} onChange={(ev) => set({ username: ev.target.value })} /></Field>
        <Field label="Senha" hint={form.id ? 'Deixe em branco para manter a atual.' : 'No Gmail e no Outlook, use uma senha de app.'}>
          <Input type="password" autoComplete="new-password" value={form.password} onChange={(ev) => setForm({ ...form, password: ev.target.value })} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_90px_1fr]">
        <Field label="Servidor IMAP (receber)"><Input placeholder="imap.gmail.com" value={e.imapHost} onChange={(ev) => set({ imapHost: ev.target.value })} /></Field>
        <Field label="Porta"><Input inputMode="numeric" placeholder={e.imapSecure ? '993' : '143'} value={e.imapPort} onChange={(ev) => set({ imapPort: ev.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Segurança">
          <Select value={e.imapSecure ? 'tls' : 'none'} onChange={(ev) => set({ imapSecure: ev.target.value === 'tls' })}>
            <option value="tls">SSL/TLS</option><option value="none">Sem criptografia (só rede interna)</option>
          </Select>
        </Field>
        <Field label="Servidor SMTP (enviar)"><Input placeholder="smtp.gmail.com" value={e.smtpHost} onChange={(ev) => set({ smtpHost: ev.target.value })} /></Field>
        <Field label="Porta"><Input inputMode="numeric" placeholder={e.smtpSecurity === 'tls' ? '465' : '587'} value={e.smtpPort} onChange={(ev) => set({ smtpPort: ev.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Segurança">
          <Select value={e.smtpSecurity} onChange={(ev) => set({ smtpSecurity: ev.target.value as EmailCfg['smtpSecurity'] })}>
            <option value="tls">SSL/TLS (465)</option><option value="starttls">STARTTLS (587)</option><option value="none">Sem criptografia (só rede interna)</option>
          </Select>
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Field label="Pasta lida"><Input className="w-40" placeholder="INBOX" value={e.folder} onChange={(ev) => set({ folder: ev.target.value })} /></Field>
        <label className="mt-5 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={e.allowSelfSigned} onChange={(ev) => set({ allowSelfSigned: ev.target.checked })} /> Aceitar certificado próprio (servidor interno)
        </label>
      </div>
      <p className="text-xs text-slate-500">E-mails não lidos da pasta viram atendimentos (respostas automáticas e “no-reply” são ignoradas) e ficam marcados como lidos. As respostas saem desta caixa, no mesmo assunto.</p>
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
      <div>{needsPin ? 'Falta ativar o número na Meta. Se ele já tinha PIN de confirmação em duas etapas, informe o PIN.' : 'Falta ligar o recebimento de mensagens (webhook).'}</div>
      <div className="flex gap-2">
        {needsPin && <Input className="max-w-32" inputMode="numeric" maxLength={6} placeholder="PIN (6 dígitos)" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />}
        <Button variant="secondary" onClick={retry} disabled={busy || (pin.length > 0 && pin.length !== 6)}>{busy ? 'Tentando...' : 'Tentar de novo'}</Button>
      </div>
      {msg && <div>{msg}</div>}
    </div>
  );
}

/** Ligações do WhatsApp (Calling API): liga/desliga o recebimento no número e mostra o estado na Meta. */
function WhatsAppCalling({ channelId }: { channelId: string }) {
  const [st, setSt] = useState<{ enabled: boolean; meta: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => api.get<{ enabled: boolean; meta: string | null }>(`/whatsapp-calls/channels/${channelId}/calling`).then(setSt).catch(() => setSt(null)), [channelId]);
  useEffect(() => { void load(); }, [load]);
  async function toggle() {
    if (!st) return;
    setBusy(true); setError('');
    try { await api.put(`/whatsapp-calls/channels/${channelId}/calling`, { enabled: !st.enabled }); await load(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  if (!st) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
      <div>
        <b>Ligações pelo WhatsApp:</b> {st.enabled ? 'recebendo' : 'desligado'}
        {st.meta && <span className="text-slate-500"> · na Meta: {st.meta === 'ENABLED' ? 'ativado' : st.meta === 'DISABLED' ? 'desativado' : st.meta}</span>}
        <div className="text-slate-500">Exige a opção Calling no número (WhatsApp Manager) e o campo <code>calls</code> assinado no webhook.</div>
        {error && <div className="text-red-600">{error}</div>}
      </div>
      <Button variant="secondary" onClick={toggle} disabled={busy}>{st.enabled ? 'Desligar' : 'Ligar'}</Button>
    </div>
  );
}
