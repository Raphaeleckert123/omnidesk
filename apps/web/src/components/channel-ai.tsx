'use client';

import { useState } from 'react';
import { Button, Field, Input, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

export interface ChannelAi {
  mode: 'inherit' | 'off' | 'custom';
  assistantName?: string;
  instructions?: string;
  model?: string;
  autoReply?: boolean;
  welcome?: string;
  maxTurns?: number;
  copilot?: boolean;
  autoClassify?: boolean;
  autoSummary?: boolean;
}

export const DEFAULT_CHANNEL_AI: ChannelAi = { mode: 'inherit' };

/** Só o que o modo usa (evita gravar campos personalizados quando o canal herda ou desliga). */
export function cleanChannelAi(v: ChannelAi): ChannelAi {
  if (v.mode !== 'custom') return { mode: v.mode };
  return {
    mode: 'custom', assistantName: v.assistantName?.trim() ?? '', instructions: v.instructions?.trim() ?? '', model: v.model?.trim() ?? '',
    autoReply: !!v.autoReply, welcome: v.welcome?.trim() ?? '', maxTurns: v.maxTurns ?? 8,
    copilot: v.copilot ?? true, autoClassify: v.autoClassify ?? true, autoSummary: v.autoSummary ?? true,
  };
}

/**
 * Assistente de IA do canal: herda a configuração da empresa, desliga a IA no canal ou personaliza nome, orientações,
 * modelo e o que fica ligado. Provedor e chave são sempre os da empresa (Administração → Inteligência artificial).
 */
export function ChannelAiFields({ value, onChange, channelId, voice = false }: {
  value: ChannelAi; onChange(v: ChannelAi): void; channelId?: string; voice?: boolean;
}) {
  const set = (patch: Partial<ChannelAi>) => onChange({ ...value, ...patch });
  const [question, setQuestion] = useState('');
  const [testing, setTesting] = useState(false);
  const [answer, setAnswer] = useState<{ reply?: string; action?: string; error?: string } | null>(null);

  async function test() {
    setTesting(true); setAnswer(null);
    try {
      const r = await api.post<{ reply: string; action: string }>('/ai/test', { question, channelId });
      setAnswer(r);
    } catch (e) { setAnswer({ error: (e as Error).message }); } finally { setTesting(false); }
  }

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="whitespace-nowrap text-sm font-semibold">Assistente de IA neste canal</span>
        <Select className="w-full max-w-60" value={value.mode} onChange={(e) => set({ mode: e.target.value as ChannelAi['mode'] })}>
          <option value="inherit">Igual ao da empresa</option>
          <option value="custom">Personalizado</option>
          <option value="off">Desligado neste canal</option>
        </Select>
      </div>
      {value.mode === 'inherit' && <p className="text-xs text-slate-500">Usa o nome, as orientações e o modelo de “Inteligência artificial”.</p>}
      {value.mode === 'off' && <p className="text-xs text-slate-500">Sem IA aqui: {voice ? 'sem resumo e classificação das ligações.' : 'sem robô de IA, copiloto, resumo e classificação.'}</p>}
      {value.mode === 'custom' && (
        <>
          {!voice && (
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Nome do assistente" hint="Vazio = o da empresa">
                <Input maxLength={60} value={value.assistantName ?? ''} onChange={(e) => set({ assistantName: e.target.value })} />
              </Field>
              <Field label="Modelo" hint="Vazio = o da empresa (mesmo provedor)">
                <Input maxLength={120} placeholder="ex.: claude-sonnet-5-5" value={value.model ?? ''} onChange={(e) => set({ model: e.target.value })} />
              </Field>
            </div>
          )}
          <Field label="Orientações deste canal" hint="Somadas às orientações da empresa. Ex.: público, tom de voz, assuntos deste canal.">
            <Textarea rows={3} maxLength={4000} value={value.instructions ?? ''} onChange={(e) => set({ instructions: e.target.value })} />
          </Field>
          {!voice && value.autoReply && (
            <div className="grid gap-3 md:grid-cols-[1fr_9rem]">
              <Field label="Mensagem antes da primeira resposta" hint="Opcional">
                <Input maxLength={1000} value={value.welcome ?? ''} onChange={(e) => set({ welcome: e.target.value })} />
              </Field>
              <Field label="Respostas até chamar humano">
                <Input type="number" min={1} max={20} value={value.maxTurns ?? 8} onChange={(e) => set({ maxTurns: Number(e.target.value) || 8 })} />
              </Field>
            </div>
          )}
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            {!voice && (
              <label className="flex items-center gap-2"><input type="checkbox" checked={value.copilot ?? true} onChange={(e) => set({ copilot: e.target.checked })} /> Copiloto para os atendentes</label>
            )}
            <label className="flex items-center gap-2"><input type="checkbox" checked={value.autoClassify ?? true} onChange={(e) => set({ autoClassify: e.target.checked })} /> Classificar ao entrar na fila</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={value.autoSummary ?? true} onChange={(e) => set({ autoSummary: e.target.checked })} /> Resumo ao finalizar</label>
          </div>
          {!voice && channelId && (
            <div className="space-y-2 rounded-md bg-slate-50 p-2">
              <div className="flex gap-2">
                <Input placeholder="Pergunte como um cliente (testa o que está salvo)" value={question} onChange={(e) => setQuestion(e.target.value)} />
                <Button variant="secondary" disabled={testing || question.trim().length < 2} onClick={test}>{testing ? 'Testando…' : 'Testar'}</Button>
              </div>
              {answer && (answer.error
                ? <p className="text-xs text-red-600">{answer.error}</p>
                : <p className="whitespace-pre-wrap text-sm"><b>{answer.action === 'handoff' ? 'Chamaria um atendente: ' : ''}</b>{answer.reply}</p>)}
            </div>
          )}
        </>
      )}
    </div>
  );
}
