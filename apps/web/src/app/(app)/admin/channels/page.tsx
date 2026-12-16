'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import type { Department } from '@/lib/types';

interface Channel {
  id: string; type: 'webchat' | 'whatsapp' | 'voice'; name: string; active: boolean; publicKey: string;
  settings: { greeting?: string; departmentMenu?: boolean; defaultDepartmentId?: string | null; phoneNumberId?: string; wabaId?: string; color?: string; flowId?: string | null };
  embedSnippet?: string; webhookUrl?: string; verifyToken?: string; hasAccessToken?: boolean; hasAppSecret?: boolean;
}

interface Form {
  id?: string; type: 'webchat' | 'whatsapp'; name: string; active: boolean;
  greeting: string; departmentMenu: boolean; defaultDepartmentId: string; color: string; phoneNumberId: string; wabaId: string; flowId: string;
  accessToken: string; appSecret: string;
}

export default function ChannelsPage() {
  const [items, setItems] = useState<Channel[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [flows, setFlows] = useState<{ id: string; name: string; publishedAt: string | null }[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get<Channel[]>('/channels').then((all) => setItems(all.filter((c) => c.type !== 'voice'))).catch(() => {});
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<{ id: string; name: string; publishedAt: string | null }[]>('/flows').then(setFlows).catch(() => {});
  }, []);
  useEffect(load, [load]);

  function edit(c?: Channel, type: Form['type'] = 'webchat') {
    setError('');
    setForm({
      id: c?.id, type: c?.type === 'whatsapp' ? 'whatsapp' : c ? 'webchat' : type, name: c?.name ?? '', active: c?.active ?? true,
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
        actions={<><Button variant="secondary" onClick={() => edit(undefined, 'whatsapp')}>+ WhatsApp</Button><Button onClick={() => edit(undefined, 'webchat')}>+ Webchat</Button></>} />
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
                  <a className="inline-flex items-center rounded-lg px-3 text-sm text-brand-600 hover:underline" target="_blank" rel="noreferrer"
                    href={`${process.env.NEXT_PUBLIC_WS_URL ?? 'http://localhost:3001'}/chat.html?channel=${c.publicKey}`}>Abrir chat em tela cheia ↗</a>
                </div>
              </div>
            )}
            {c.type === 'whatsapp' && (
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
        <p className="text-sm text-slate-500">Linhas de telefone (PABX) ficam em <Link href="/admin/voice" className="text-brand-600 hover:underline">Telefonia (PABX)</Link>.</p>
      </div>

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
