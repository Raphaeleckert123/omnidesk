'use client';

/**
 * Janela "Nova conversa (WhatsApp)": o atendente inicia o contato com um template aprovado.
 */
import { useEffect, useState } from 'react';
import { Button, ErrorText, Field, Input, Modal, Select } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { type ConversationView, type Department } from '@/lib/types';
import { useTemplates, TemplatePicker } from './composer';

export function OutboundModal({ channels, onClose, onOpen }: { channels: { id: string; name: string }[]; onClose(): void; onOpen(id: string): void }) {
  const [channelId, setChannelId] = useState(channels[0]?.id ?? '');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [departments, setDepartments] = useState<Department[]>([]);
  const [value, setValue] = useState({ key: '', variables: [] as string[] });
  const [error, setError] = useState('');
  const [existing, setExisting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { templates, error: loadError } = useTemplates(channelId || null);

  useEffect(() => { api.get<Department[]>('/departments').then(setDepartments).catch(() => {}); }, []);

  async function start() {
    const [tname, language] = value.key.split('|');
    setBusy(true);
    setError('');
    setExisting(null);
    try {
      const conv = await api.post<ConversationView>('/conversations/outbound', {
        channelId, phone, ...(name.trim() ? { name: name.trim() } : {}), ...(departmentId ? { departmentId } : {}),
        template: { name: tname, language, variables: value.variables },
      });
      onOpen(conv.id);
    } catch (e) {
      setError((e as Error).message);
      const data = (e as ApiError).data as { conversationId?: string } | undefined;
      if (data?.conversationId) setExisting(data.conversationId);
    } finally { setBusy(false); }
  }

  return (
    <Modal open title="Nova conversa pelo WhatsApp" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={start} disabled={busy || !value.key || !phone}>Iniciar conversa</Button></>}>
      <p className="text-xs text-slate-500">Pela regra da Meta, a primeira mensagem de uma conversa iniciada pela empresa precisa ser um template aprovado.</p>
      {channels.length > 1 && (
        <Field label="Número de envio">
          <Select value={channelId} onChange={(e) => { setChannelId(e.target.value); setValue({ key: '', variables: [] }); }}>
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Telefone com DDD" hint="Outro país: comece com + e o código do país."><Input placeholder="5511999998888" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
        <Field label="Nome (opcional)"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      </div>
      <Field label="Setor">
        <Select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
          <option value="">Meu primeiro setor</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </Select>
      </Field>
      {templates === null && !loadError && <p className="text-sm text-slate-500">Carregando templates...</p>}
      <ErrorText>{loadError}</ErrorText>
      {templates && <TemplatePicker templates={templates} value={value} onChange={setValue} />}
      <ErrorText>{error}</ErrorText>
      {existing && <Button variant="secondary" onClick={() => onOpen(existing)}>Abrir conversa em andamento</Button>}
    </Modal>
  );
}
