'use client';

/**
 * Caixa de resposta do atendente: texto, nota interna, anexos, respostas rápidas, assistente de escrita da IA e envio de templates do WhatsApp (fora da janela de 24 h).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, cx, ErrorText, Field, Input, Modal, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { CHANNEL_LABEL, templateBody, templateVarCount, WHATSAPP_WINDOW_MS, type ConversationView, type QuickReply, type WaTemplate } from '@/lib/types';
import { REWRITE_MODES } from './shared';
import { useAiEnabled } from './insights';

export function Composer({ conv, canReply }: { conv: ConversationView; canReply: boolean }) {
  const conversationId = conv.id;
  const [text, setText] = useState('');
  const [internal, setInternal] = useState(!canReply);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [replies, setReplies] = useState<QuickReply[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [aiNote, setAiNote] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [rewriteOpen, setRewriteOpen] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [undo, setUndo] = useState<string | null>(null);
  const aiEnabled = useAiEnabled(conv.channel.id, 'copilot');
  const fileRef = useRef<HTMLInputElement>(null);

  const isWhatsApp = conv.channel.type === 'whatsapp';
  const isVoice = conv.channel.type === 'voice';
  const isMetaDm = conv.channel.type === 'instagram' || conv.channel.type === 'messenger';
  const sinceInbound = conv.lastInboundAt ? Date.now() - new Date(conv.lastInboundAt).getTime() : Infinity;
  // WhatsApp: 24h (depois só template). Instagram/Messenger: até 7 dias (marcação de atendimento humano).
  const windowOpen = isWhatsApp ? sinceInbound < WHATSAPP_WINDOW_MS : isMetaDm ? sinceInbound < 7 * 24 * 3600_000 : true;
  // Telefone: com o cliente se fala na ligação; aqui ficam só as notas internas (também depois de encerrada).
  const canSendToClient = canReply && windowOpen && !isVoice;

  useEffect(() => { api.get<QuickReply[]>('/quick-replies').then(setReplies).catch(() => {}); }, []);
  // Ao perder a permissão, força nota interna; ao ganhar (ex.: clicou em Atender), volta a falar com o cliente.
  useEffect(() => { setInternal(!canSendToClient); }, [canSendToClient]);

  const slash = text.startsWith('/') && !text.includes(' ') ? text.slice(1).toLowerCase() : null;
  const suggestions = useMemo(() => (slash === null ? [] : replies.filter((r) => r.shortcut.startsWith(slash)).slice(0, 6)), [slash, replies]);

  if (conv.status === 'closed' && !isVoice) return <div className="border-t border-slate-200 bg-white px-5 py-4 text-center text-sm text-slate-500">Atendimento finalizado.</div>;

  async function send() {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError('');
    try {
      await api.post(`/conversations/${conversationId}/messages`, { body, internal });
      setText('');
      setAiNote('');
      setUndo(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function suggest() {
    setSuggesting(true);
    setError('');
    setAiNote('');
    try {
      const r = await api.post<{ reply: string; note: string; sources: string[] }>(`/conversations/${conversationId}/ai/suggest`);
      setText(r.reply);
      setAiNote([r.note, r.sources.length ? `Fontes: ${r.sources.join(', ')}` : ''].filter(Boolean).join(' · '));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSuggesting(false);
    }
  }

  /** Melhora a escrita do rascunho (corrigir, mais cordial...) e guarda o texto anterior para desfazer. */
  async function rewrite(mode: string) {
    const draft = text.trim();
    setRewriteOpen(false);
    if (!draft || rewriting) return;
    setRewriting(true);
    setError('');
    try {
      const r = await api.post<{ text: string }>('/ai/rewrite', { text: draft, mode, conversationId });
      setUndo(text);
      setText(r.text);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRewriting(false);
    }
  }

  async function upload(file: File) {
    setSending(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      if (text.trim()) form.append('caption', text.trim());
      form.append('internal', String(internal));
      await api.upload(`/conversations/${conversationId}/attachments`, form);
      setText('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  return (
    <div className="relative border-t border-slate-200 bg-white p-3">
      {isWhatsApp && canReply && !windowOpen && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>A janela de 24h do WhatsApp está fechada. Para falar com o cliente, envie um template aprovado.</span>
          <Button className="shrink-0 py-1" onClick={() => setTemplateOpen(true)}>Enviar template</Button>
        </div>
      )}
      {isMetaDm && canReply && !windowOpen && (
        <div className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          A Meta só permite responder no {CHANNEL_LABEL[conv.channel.type]} até 7 dias depois da última mensagem do cliente. Aguarde ele escrever de novo.
        </div>
      )}
      {suggestions.length > 0 && (
        <ul className="absolute bottom-full left-3 mb-1 w-96 overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg">
          {suggestions.map((r) => (
            <li key={r.id}>
              <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => setText(r.body)}>
                <span className="text-xs font-semibold text-brand-600">/{r.shortcut}</span>
                <span className="block truncate text-sm text-slate-600">{r.body}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <div className="mb-2"><ErrorText>{error}</ErrorText></div>}
      {undo !== null && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900">
          <span>✨ Texto melhorado pela IA — revise antes de enviar.</span>
          <span className="flex gap-3">
            <button className="font-medium hover:underline" onClick={() => { setText(undo); setUndo(null); }}>Desfazer</button>
            <button className="text-fuchsia-400 hover:text-fuchsia-700" aria-label="Fechar" onClick={() => setUndo(null)}>×</button>
          </span>
        </div>
      )}
      {aiNote && (
        <div className="mb-2 flex items-start justify-between gap-2 rounded-lg bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900">
          <span>✨ Sugestão da IA — revise antes de enviar. {aiNote}</span>
          <button className="text-fuchsia-400 hover:text-fuchsia-700" aria-label="Fechar" onClick={() => setAiNote('')}>×</button>
        </div>
      )}
      <div
        className={cx('rounded-xl border', internal ? 'border-amber-300 bg-amber-50' : 'border-slate-300')}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void upload(f); }}
      >
        <textarea
          value={text}
          onChange={(e) => { setText(e.target.value); if (!e.target.value) setUndo(null); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (suggestions.length === 1 && slash !== null) setText(suggestions[0]!.body);
              else void send();
            }
          }}
          onPaste={(e) => { const f = e.clipboardData.files[0]; if (f) { e.preventDefault(); void upload(f); } }}
          rows={3}
          maxLength={4000}
          placeholder={internal ? 'Nota interna (o cliente não vê)...' : 'Digite sua mensagem... ( / para respostas rápidas, Shift+Enter para nova linha)'}
          className="block w-full resize-none bg-transparent px-3 py-2 text-sm outline-none"
        />
        <div className="flex items-center justify-between gap-2 px-3 pb-2">
          <div className="flex items-center gap-3">
            <label className={cx('flex items-center gap-2 text-xs', canSendToClient ? 'text-slate-600' : 'text-slate-400')}>
              <input type="checkbox" checked={internal} disabled={!canSendToClient} onChange={(e) => setInternal(e.target.checked)} />
              Nota interna
              {isVoice ? <span>(chamada telefônica: registre aqui o que foi tratado)</span> : !canReply && <span>(assuma o atendimento para responder ao cliente)</span>}
            </label>
            {isWhatsApp && canReply && windowOpen && (
              <button className="text-xs font-medium text-brand-600 hover:underline" onClick={() => setTemplateOpen(true)}>Template</button>
            )}
            {aiEnabled && canReply && (
              <button className="text-xs font-medium text-fuchsia-700 hover:underline disabled:opacity-50" disabled={suggesting} onClick={suggest}
                title="A IA lê a conversa e a base de conhecimento e escreve uma sugestão para você revisar">
                {suggesting ? '✨ Pensando...' : '✨ Sugerir resposta'}
              </button>
            )}
            {aiEnabled && (
              <div className="relative">
                <button className="text-xs font-medium text-fuchsia-700 hover:underline disabled:opacity-50" disabled={rewriting || !text.trim()}
                  onClick={() => setRewriteOpen((v) => !v)} title="A IA corrige e melhora o texto que você escreveu, sem mudar o sentido">
                  {rewriting ? '✨ Melhorando...' : '✨ Melhorar ▾'}
                </button>
                {rewriteOpen && (
                  <>
                    <div className="fixed inset-0 z-10" onClick={() => setRewriteOpen(false)} />
                    <ul className="absolute bottom-full left-0 z-20 mb-1 w-48 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
                      {REWRITE_MODES.map((m) => (
                        <li key={m.id}>
                          <button className="block w-full px-3 py-1.5 text-left text-sm hover:bg-slate-50" onClick={() => rewrite(m.id)}>
                            {m.label}<span className="block text-[11px] text-slate-500">{m.hint}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1">
            <input ref={fileRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
              accept="image/jpeg,image/png,image/webp,image/gif,audio/*,video/mp4,video/3gpp,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip" />
            <Button variant="ghost" className="px-2 py-1.5" title="Anexar arquivo (até 16 MB)" aria-label="Anexar arquivo" disabled={sending || (!internal && !canSendToClient)}
              onClick={() => fileRef.current?.click()}>📎</Button>
            <Button onClick={send} disabled={sending || !text.trim()} className="px-4 py-1.5">{sending ? 'Enviando...' : 'Enviar'}</Button>
          </div>
        </div>
      </div>
      {templateOpen && <TemplateModal conv={conv} onClose={() => setTemplateOpen(false)} />}
    </div>
  );
}

export function useTemplates(channelId: string | null) {
  const [templates, setTemplates] = useState<WaTemplate[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!channelId) return;
    setTemplates(null);
    setError('');
    api.get<WaTemplate[]>(`/channels/${channelId}/templates`).then(setTemplates).catch((e) => setError((e as Error).message));
  }, [channelId]);
  return { templates, error };
}

export function TemplatePicker({ templates, value, onChange }: {
  templates: WaTemplate[]; value: { key: string; variables: string[] }; onChange(v: { key: string; variables: string[] }): void;
}) {
  const t = templates.find((x) => `${x.name}|${x.language}` === value.key);
  const count = t ? templateVarCount(t) : 0;
  const preview = t ? templateBody(t).replace(/\{\{(\d+)\}\}/g, (_, n) => value.variables[Number(n) - 1] || `{{${n}}}`) : '';
  return (
    <>
      <Field label="Template aprovado">
        <Select value={value.key} onChange={(e) => onChange({ key: e.target.value, variables: [] })}>
          <option value="">Escolha...</option>
          {templates.map((x) => <option key={`${x.name}|${x.language}`} value={`${x.name}|${x.language}`}>{x.name} ({x.language})</option>)}
        </Select>
      </Field>
      {Array.from({ length: count }, (_, i) => (
        <Field key={i} label={`Variável {{${i + 1}}}`}>
          <Input value={value.variables[i] ?? ''} onChange={(e) => { const v = [...value.variables]; v[i] = e.target.value; onChange({ ...value, variables: v }); }} />
        </Field>
      ))}
      {t && <div className="whitespace-pre-wrap rounded-lg bg-emerald-50 p-3 text-sm text-emerald-950">{preview}</div>}
    </>
  );
}

export function TemplateModal({ conv, onClose }: { conv: ConversationView; onClose(): void }) {
  const { templates, error: loadError } = useTemplates(conv.channel.id);
  const [value, setValue] = useState({ key: '', variables: [] as string[] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function send() {
    const [name, language] = value.key.split('|');
    setBusy(true);
    setError('');
    try {
      await api.post(`/conversations/${conv.id}/template`, { name, language, variables: value.variables });
      onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <Modal open title="Enviar template do WhatsApp" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={send} disabled={busy || !value.key}>Enviar</Button></>}>
      {templates === null && !loadError && <p className="text-sm text-slate-500">Carregando templates...</p>}
      <ErrorText>{loadError}</ErrorText>
      {templates && (templates.length ? <TemplatePicker templates={templates} value={value} onChange={setValue} /> : <p className="text-sm text-slate-500">Nenhum template aprovado nesta conta.</p>)}
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
