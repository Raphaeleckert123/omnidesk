'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Select, Textarea } from '@/components/ui';
import { AiBreakerCard } from '@/components/ai-breaker';
import { api } from '@/lib/api';

interface Provider { id: string; label: string; models: string[]; needsKey: boolean; hint: string; fixedUrl: boolean }
interface AiSettings {
  enabled: boolean; provider: string; model: string; baseUrl: string | null; assistantName: string; instructions: string;
  autoClassify: boolean; autoSummary: boolean; maskSensitive: boolean; monthlyTokenLimit: number;
  autoReview: boolean; reviewVisibleToAgent: boolean; reviewGuidelines: string;
  hasOwnKey: boolean; platformKeyAvailable: boolean; configured: boolean;
  usage: { month: string; inputTokens: number; outputTokens: number; requests: number };
}
interface TestResult { action: 'answer' | 'handoff' | 'resolved'; reply: string; sources: string[]; reason: string; articlesFound: string[] }

const ACTION_LABEL: Record<TestResult['action'], string> = { answer: 'Respondeu', handoff: 'Chamaria um atendente', resolved: 'Consideraria resolvido' };
const fmt = (n: number) => n.toLocaleString('pt-BR');

export default function AiSettingsPage() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [s, setS] = useState<AiSettings | null>(null);
  const [apiKey, setApiKey] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [question, setQuestion] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState('');

  useEffect(() => {
    api.get<Provider[]>('/ai/providers').then(setProviders);
    api.get<AiSettings>('/settings/ai').then(setS);
  }, []);
  if (!s || !providers.length) return <p className="text-sm text-slate-500">Carregando...</p>;

  const prov = providers.find((p) => p.id === s.provider) ?? providers[0]!;
  const set = (patch: Partial<AiSettings>) => setS({ ...s, ...patch });

  function changeProvider(id: string) {
    const p = providers.find((x) => x.id === id)!;
    set({ provider: id, model: p.models[0] ?? '', baseUrl: p.fixedUrl || id === 'anthropic' ? null : s!.baseUrl });
    setApiKey(undefined);
  }

  async function save() {
    setError('');
    try {
      const body = {
        enabled: s!.enabled, provider: s!.provider, model: s!.model, baseUrl: s!.baseUrl || null,
        assistantName: s!.assistantName, instructions: s!.instructions, autoClassify: s!.autoClassify,
        autoSummary: s!.autoSummary, maskSensitive: s!.maskSensitive, monthlyTokenLimit: Number(s!.monthlyTokenLimit) || 0,
        autoReview: s!.autoReview, reviewVisibleToAgent: s!.reviewVisibleToAgent, reviewGuidelines: s!.reviewGuidelines,
        ...(apiKey !== undefined ? { apiKey } : {}),
      };
      setS(await api.put<AiSettings>('/settings/ai', body));
      setApiKey(undefined);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) { setError((e as Error).message); }
  }

  async function test() {
    setTesting(true); setTestError(''); setResult(null);
    try { setResult(await api.post<TestResult>('/ai/test', { question })); } catch (e) { setTestError((e as Error).message); } finally { setTesting(false); }
  }

  const used = s.usage.inputTokens + s.usage.outputTokens;
  const pct = s.monthlyTokenLimit > 0 ? Math.min(100, Math.round((used / s.monthlyTokenLimit) * 100)) : 0;
  const keyStatus = s.hasOwnKey ? 'Chave da empresa salva' : prov.id === 'anthropic' && s.platformKeyAvailable ? 'Usando a chave do servidor' : prov.needsKey ? 'Nenhuma chave salva' : 'Não precisa de chave';

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Inteligência artificial"
        description="Assistente virtual nos fluxos, sugestões de resposta, classificação e resumo dos atendimentos."
        actions={s.configured ? (s.enabled ? <Badge color="green">Ativa</Badge> : <Badge>Desligada</Badge>) : <Badge color="yellow">Falta configurar</Badge>} />

      <AiBreakerCard />

      <Card className="space-y-4 p-5">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Ativar recursos de IA para esta empresa
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Provedor">
            <Select value={s.provider} onChange={(e) => changeProvider(e.target.value)}>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          </Field>
          <Field label="Modelo" hint={prov.models.length ? undefined : 'Nome exato do modelo no provedor'}>
            <Input list="ai-models" value={s.model} onChange={(e) => set({ model: e.target.value })} placeholder={prov.id === 'local' ? 'ex.: llama3.1' : 'nome do modelo'} />
            <datalist id="ai-models">{prov.models.map((m) => <option key={m} value={m} />)}</datalist>
          </Field>
        </div>
        {prov.hint && <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">{prov.hint}</p>}
        {!prov.fixedUrl && prov.id !== 'anthropic' && (
          <Field label="Endereço da API" hint={prov.id === 'local' ? 'Ex.: http://ollama:11434/v1 — o host precisa estar em AI_ALLOWED_PRIVATE_HOSTS no servidor.' : 'Precisa ser https://'}>
            <Input value={s.baseUrl ?? ''} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="https://..." />
          </Field>
        )}
        <Field label="Chave da API" hint={`${keyStatus}. A chave é guardada criptografada e nunca é exibida de novo.`}>
          <div className="flex gap-2">
            <Input type="password" autoComplete="off" value={apiKey ?? ''} placeholder={s.hasOwnKey ? '•••••••• (deixe em branco para manter)' : 'cole a chave aqui'}
              onChange={(e) => setApiKey(e.target.value || undefined)} />
            {s.hasOwnKey && <Button variant="secondary" onClick={() => setApiKey('')} disabled={apiKey === ''}>{apiKey === '' ? 'Será removida' : 'Remover'}</Button>}
          </div>
        </Field>
      </Card>

      <Card className="space-y-4 p-5">
        <h2 className="font-semibold">Comportamento</h2>
        <Field label="Nome do assistente"><Input value={s.assistantName} onChange={(e) => set({ assistantName: e.target.value })} /></Field>
        <Field label="Instruções gerais" hint="Tom de voz, o que pode ou não prometer, informações da empresa. Os fatos devem ficar na base de conhecimento.">
          <Textarea rows={5} value={s.instructions} onChange={(e) => set({ instructions: e.target.value })} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.autoClassify} onChange={(e) => set({ autoClassify: e.target.checked })} />
          Classificar automaticamente quando o cliente entra na fila (assunto, sentimento, urgência)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.autoSummary} onChange={(e) => set({ autoSummary: e.target.checked })} />
          Gerar resumo automaticamente ao finalizar o atendimento
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.maskSensitive} onChange={(e) => set({ maskSensitive: e.target.checked })} />
          Ocultar CPF, CNPJ e cartões antes de enviar ao provedor (recomendado — LGPD)
        </label>
      </Card>

      <Card className="space-y-4 p-5">
        <div>
          <h2 className="font-semibold">Avaliação do atendente</h2>
          <p className="text-sm text-slate-500">A IA analisa como o atendente conduziu o atendimento: cordialidade, clareza e escrita, empatia, resolução, agilidade e procedimentos. Resultados em <Link className="text-brand-600 underline" href="/quality">Qualidade</Link>.</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.autoReview} onChange={(e) => set({ autoReview: e.target.checked })} />
          Avaliar automaticamente ao finalizar cada atendimento humano (inclusive ligações transcritas)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={s.reviewVisibleToAgent} onChange={(e) => set({ reviewVisibleToAgent: e.target.checked })} />
          O atendente vê as avaliações dos próprios atendimentos
        </label>
        <Field label="Regras da empresa para o atendimento" hint="Opcional. Ex.: sempre informar o protocolo; não prometer prazo sem consultar o sistema; despedir-se pelo nome.">
          <Textarea rows={3} maxLength={4000} value={s.reviewGuidelines ?? ''} onChange={(e) => set({ reviewGuidelines: e.target.value })} />
        </Field>
      </Card>

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Consumo ({s.usage.month.split('-').reverse().join('/')})</h2>
        <p className="text-sm text-slate-600">{fmt(s.usage.requests)} chamadas · {fmt(s.usage.inputTokens)} tokens de entrada · {fmt(s.usage.outputTokens)} de saída</p>
        {s.monthlyTokenLimit > 0 && (
          <div className="h-2 overflow-hidden rounded-full bg-slate-100"><div className={pct >= 90 ? 'h-full bg-red-500' : 'h-full bg-brand-500'} style={{ width: `${pct}%` }} /></div>
        )}
        <Field label="Limite mensal de tokens" hint="0 = sem limite. Ao atingir, a IA para e os clientes vão direto para atendentes.">
          <Input type="number" min={0} className="block max-w-48" value={s.monthlyTokenLimit} onChange={(e) => set({ monthlyTokenLimit: Number(e.target.value) })} />
        </Field>
      </Card>

      <ErrorText>{error}</ErrorText>
      <Button onClick={save}>{saved ? 'Salvo ✓' : 'Salvar'}</Button>

      <TranscriptionCard />

      <Card className="space-y-3 p-5">
        <h2 className="font-semibold">Testar o assistente</h2>
        <p className="text-sm text-slate-500">Faça uma pergunta como se fosse um cliente. Usa a <Link className="text-brand-600 underline" href="/admin/knowledge">base de conhecimento</Link> e as configurações salvas.</p>
        <div className="flex gap-2">
          <Input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Ex.: Qual o prazo de entrega?" onKeyDown={(e) => e.key === 'Enter' && question.trim().length > 1 && test()} />
          <Button onClick={test} disabled={testing || question.trim().length < 2}>{testing ? 'Pensando...' : 'Perguntar'}</Button>
        </div>
        <ErrorText>{testError}</ErrorText>
        {result && (
          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
            <Badge color={result.action === 'answer' ? 'green' : result.action === 'handoff' ? 'yellow' : 'blue'}>{ACTION_LABEL[result.action]}</Badge>
            <p className="whitespace-pre-wrap">{result.reply}</p>
            {result.reason && <p className="text-xs text-slate-500">Motivo: {result.reason}</p>}
            <p className="text-xs text-slate-500">
              Artigos encontrados: {result.articlesFound.length ? result.articlesFound.join(', ') : 'nenhum'}
              {result.sources.length > 0 && <> · Usados na resposta: {result.sources.join(', ')}</>}
            </p>
          </div>
        )}
      </Card>
    </div>
  );
}

interface TProvider { id: string; label: string; models: string[]; needsKey: boolean; hint: string; fixedUrl: boolean }
interface TSettings {
  enabled: boolean; provider: string; model: string; baseUrl: string | null; language: string; autoAudio: boolean; autoCalls: boolean; monthlyMinutes: number;
  hasOwnKey: boolean; usesAiKey: boolean; configured: boolean; usage: { month: string; transcriptions: number; audioMinutes: number };
}

/** Transcrição de áudio: provedor próprio (Whisper e compatíveis), separado do modelo de texto. */
function TranscriptionCard() {
  const [providers, setProviders] = useState<TProvider[]>([]);
  const [t, setT] = useState<TSettings | null>(null);
  const [apiKey, setApiKey] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api.get<TProvider[]>('/ai/transcription/providers').then(setProviders).catch(() => {});
    api.get<TSettings>('/settings/transcription').then(setT).catch(() => {});
  }, []);
  if (!t || !providers.length) return null;
  const prov = providers.find((p) => p.id === t.provider) ?? providers[0]!;
  const set = (patch: Partial<TSettings>) => setT({ ...t, ...patch });

  async function save() {
    setError('');
    try {
      setT(await api.put<TSettings>('/settings/transcription', {
        enabled: t!.enabled, provider: t!.provider, model: t!.model, baseUrl: t!.baseUrl || null, language: t!.language.trim(),
        autoAudio: t!.autoAudio, autoCalls: t!.autoCalls, monthlyMinutes: Number(t!.monthlyMinutes) || 0, ...(apiKey !== undefined ? { apiKey } : {}),
      }));
      setApiKey(undefined); setSaved(true); setTimeout(() => setSaved(false), 2000);
    } catch (e) { setError((e as Error).message); }
  }

  const keyStatus = t.hasOwnKey ? 'Chave própria salva' : t.usesAiKey ? 'Usando a mesma chave da IA (mesmo provedor)' : prov.needsKey ? 'Nenhuma chave salva' : 'Não precisa de chave';
  return (
    <Card className="space-y-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Transcrição de áudio</h2>
          <p className="text-sm text-slate-500">Mensagens de voz e gravações de ligações viram texto: o atendente lê sem ouvir, e a IA usa o texto no resumo, no copiloto e na avaliação.</p>
        </div>
        {t.configured ? (t.enabled ? <Badge color="green">Ativa</Badge> : <Badge>Desligada</Badge>) : <Badge color="yellow">Falta configurar</Badge>}
      </div>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={t.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Ativar transcrição
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Serviço">
          <Select value={t.provider} onChange={(e) => { const p = providers.find((x) => x.id === e.target.value)!; set({ provider: p.id, model: p.models[0] ?? '', baseUrl: p.fixedUrl ? null : t.baseUrl }); setApiKey(undefined); }}>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </Select>
        </Field>
        <Field label="Modelo">
          <Input list="tr-models" value={t.model} onChange={(e) => set({ model: e.target.value })} placeholder="ex.: whisper-1" />
          <datalist id="tr-models">{prov.models.map((m) => <option key={m} value={m} />)}</datalist>
        </Field>
      </div>
      {prov.hint && <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">{prov.hint}</p>}
      {!prov.fixedUrl && (
        <Field label="Endereço do servidor" hint={prov.id === 'local' ? 'Ex.: http://whisper:8000/v1 (precisa estar em AI_ALLOWED_PRIVATE_HOSTS no servidor).' : 'Precisa ser https://'}>
          <Input value={t.baseUrl ?? ''} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="http://whisper:8000/v1" />
        </Field>
      )}
      <Field label="Chave da API" hint={`${keyStatus}. Guardada criptografada.`}>
        <div className="flex gap-2">
          <Input type="password" autoComplete="off" value={apiKey ?? ''} placeholder={t.hasOwnKey ? '•••••••• (deixe em branco para manter)' : 'cole a chave aqui'} onChange={(e) => setApiKey(e.target.value || undefined)} />
          {t.hasOwnKey && <Button variant="secondary" onClick={() => setApiKey('')} disabled={apiKey === ''}>{apiKey === '' ? 'Será removida' : 'Remover'}</Button>}
        </div>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Idioma" hint="pt = português. Vazio = detectar.">
          <Input value={t.language} maxLength={3} onChange={(e) => set({ language: e.target.value.toLowerCase() })} />
        </Field>
        <Field label="Limite de minutos por mês" hint={`0 = sem limite. Este mês: ${t.usage.transcriptions} áudios, ~${t.usage.audioMinutes} min.`}>
          <Input type="number" min={0} value={t.monthlyMinutes} onChange={(e) => set({ monthlyMinutes: Number(e.target.value) })} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={t.autoAudio} onChange={(e) => set({ autoAudio: e.target.checked })} /> Transcrever sozinho as mensagens de voz (senão, pelo botão “Transcrever”)
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={t.autoCalls} onChange={(e) => set({ autoCalls: e.target.checked })} /> Transcrever sozinho as gravações das ligações (depois a IA resume e avalia)
      </label>
      <ErrorText>{error}</ErrorText>
      <Button onClick={save}>{saved ? 'Salvo ✓' : 'Salvar transcrição'}</Button>
    </Card>
  );
}
