'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { ShortRetention } from '@/components/retention';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { ChannelAiFields, cleanChannelAi, DEFAULT_CHANNEL_AI, type ChannelAi } from '@/components/channel-ai';
import { AudioList } from '@/components/voice-audio';
import { useTags } from '@/components/tags';
import type { Department, UserRow, VoiceMe, VoiceQueueRow } from '@/lib/types';
import { Extensions } from './extensions';
import { Queues } from './queues';

interface IvrOption { digit: string; departmentId: string; queueId?: string; priority?: number }
interface Priority { tags?: { tagId: string; priority: number }[]; repeatMinutes?: number; openConversation?: boolean }
interface VoiceChannel {
  id: string; type: 'voice'; name: string; publicKey: string; active: boolean; hasSipPassword: boolean; prompts: Record<string, string>;
  settings: {
    ai?: ChannelAi;
    defaultDepartmentId?: string | null;
    trunk?: {
      host: string; port?: number; transport?: Transport; username?: string; register?: boolean;
      fromNumbers?: { number: string; label?: string }[]; fromNumber?: string; callerIdMode?: 'pai' | 'from';
      srtp?: boolean; allowedIps?: string[]; maxCalls?: number;
    };
    intercom?: boolean;
    voice?: {
      ivr?: IvrOption[]; ivrTimeoutSeconds?: number; identifyDocument?: boolean; record?: boolean; maxWaitSeconds?: number; overflowDepartmentId?: string | null;
      wrapUpSeconds?: number; ringSeconds?: number; prompts?: Record<string, string>; slaSeconds?: number; recordingRetentionDays?: number;
      outbound?: Outbound;
      defaultQueueId?: string | null; priority?: Priority;
    };
  };
}

type Transport = 'udp' | 'tcp' | 'tls';
interface Outbound {
  enabled?: boolean; mobile?: boolean; landline?: boolean; tollFree?: boolean; international?: boolean; countryCodes?: string[];
  blockedPrefixes?: string[]; maxPerAgentHour?: number; maxConcurrent?: number; maxPerDay?: number; maxMinutesPerCall?: number; maxMinutesPerDay?: number;
  manualDial?: 'nobody' | 'supervisors' | 'everyone'; dialFormat?: 'e164' | 'ddd' | 'zero_ddd' | 'csp'; csp?: string; localDdd?: string; onlyBusinessHours?: boolean;
  backupChannelId?: string | null;
}

interface Form {
  id?: string; name: string; active: boolean; intercom: boolean;
  host: string; port: string; transport: Transport; username: string; register: boolean; sipPassword: string; hasSipPassword: boolean;
  srtp: boolean; allowedIps: string; maxCalls: string;
  /** Números de saída, um por linha ("número, nome"). */
  numbers: string; fromNumber: string; callerIdMode: 'pai' | 'from';
  ai: ChannelAi; defaultDepartmentId: string; ivr: IvrOption[]; ivrTimeoutSeconds: string; identifyDocument: boolean; record: boolean; maxWaitSeconds: string;
  overflowDepartmentId: string; wrapUpSeconds: string; ringSeconds: string; slaSeconds: string; retention: string;
  out: Required<Pick<Outbound, 'enabled' | 'mobile' | 'landline' | 'tollFree' | 'international' | 'manualDial' | 'dialFormat' | 'onlyBusinessHours'>>;
  outCountries: string; outBlocked: string; outHour: string; outConcurrent: string; outDay: string; outCsp: string; outDdd: string; outCallMin: string; outDayMin: string; outBackup: string;
  defaultQueueId: string; priorityTags: { tagId: string; priority: number }[]; repeatMinutes: string; openConversation: boolean;
}

interface LineStatus {
  channelId: string; level: 'ok' | 'warn' | 'error' | 'off'; title: string; detail: string | null; lastInboundAt: string | null;
  lastFailure: { at: string; to: string; reason: string } | null;
  lastRefused: { at: string; from: string; reason: string } | null;
}
const LINE_TONE = { ok: 'bg-emerald-50 text-emerald-900', warn: 'bg-amber-50 text-amber-900', error: 'bg-red-50 text-red-800', off: 'bg-slate-50 text-slate-600' };

/** Situação da linha na operadora e a última ligação que não passou. */
function LineSituation({ line }: { line: LineStatus }) {
  return (
    <div className={`space-y-0.5 rounded-lg px-3 py-2 text-xs ${LINE_TONE[line.level]}`}>
      <div className="text-sm font-semibold">{line.title}</div>
      {line.detail && <div>{line.detail}</div>}
      <div>Última ligação recebida: {line.lastInboundAt ? dateTime(line.lastInboundAt) : 'nenhuma até agora'}</div>
      {line.lastFailure && <div>Última ligação de saída que falhou ({dateTime(line.lastFailure.at)}, para {line.lastFailure.to}): {line.lastFailure.reason}.</div>}
      {line.lastRefused && <div>Última chamada recusada pela central ({dateTime(line.lastRefused.at)}, de {line.lastRefused.from}): {line.lastRefused.reason}.</div>}
    </div>
  );
}

const pick = (labels: Record<string, string>, keep: (name: string) => boolean) => Object.fromEntries(Object.entries(labels).filter(([n]) => keep(n)));
const list = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

/** "51 3333-0001, Cobrança" → { number: '5133330001', label: 'Cobrança' }, uma por linha. */
const parseNumbers = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
  const [first = '', ...rest] = l.split(/[,;\t]/);
  const label = rest.join(',').trim();
  return { number: first.replace(/[\s().-]/g, ''), ...(label ? { label } : {}) };
});

const num = (s: string, fallback: number) => (s.trim() === '' || Number.isNaN(Number(s)) ? fallback : Math.round(Number(s)));

export default function VoiceAdminPage() {
  const [items, setItems] = useState<VoiceChannel[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [status, setStatus] = useState<VoiceMe | null>(null);
  const [queues, setQueues] = useState<VoiceQueueRow[]>([]);
  const { tags } = useTags('customer');
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [lines, setLines] = useState<LineStatus[]>([]);

  const loadLines = useCallback(() => {
    api.get<LineStatus[]>('/voice/lines/status').then(setLines).catch(() => setLines([]));
  }, []);
  useEffect(() => {
    const timer = setInterval(loadLines, 20_000);
    return () => clearInterval(timer);
  }, [loadLines]);

  const load = useCallback(() => {
    loadLines();
    api.get<VoiceChannel[]>('/channels').then((all) => setItems(all.filter((c) => c.type === 'voice'))).catch(() => {});
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
    api.get<VoiceMe>('/voice/me').then(setStatus).catch(() => setStatus(null));
    api.get<VoiceQueueRow[]>('/voice/queues').then(setQueues).catch(() => {});
  }, [loadLines]);
  useEffect(load, [load]);

  const deptName = (id?: string | null) => departments.find((d) => d.id === id)?.name ?? '—';
  // A fila principal de um setor tem o mesmo id do setor; as extras têm id próprio.
  const queueName = (id?: string | null) => queues.find((q) => q.id === id)?.name ?? (id ? deptName(id) : 'primeiro setor da lista');
  const target = (id: string) => {
    const q = queues.find((x) => x.id === id);
    return { departmentId: q?.departmentId ?? id, queueId: q && !q.main ? q.id : undefined };
  };

  function edit(c?: VoiceChannel) {
    setError('');
    const t = c?.settings.trunk;
    const v = c?.settings.voice;
    const o = v?.outbound;
    setForm({
      id: c?.id, name: c?.name ?? 'Telefone', active: c?.active ?? true, intercom: !!c?.settings.intercom,
      host: t?.host ?? '', port: t?.port ? String(t.port) : '', transport: t?.transport ?? 'udp', username: t?.username ?? '',
      register: t?.register ?? true, sipPassword: '', hasSipPassword: !!c?.hasSipPassword,
      srtp: !!t?.srtp, allowedIps: (t?.allowedIps ?? []).join(', '), maxCalls: t?.maxCalls ? String(t.maxCalls) : '',
      numbers: (t?.fromNumbers ?? (t?.fromNumber ? [{ number: t.fromNumber }] : [])).map((n: { number: string; label?: string }) => (n.label ? `${n.number}, ${n.label}` : n.number)).join('\n'),
      fromNumber: t?.fromNumber ?? '', callerIdMode: t?.callerIdMode ?? 'pai',
      slaSeconds: String(v?.slaSeconds ?? 20), retention: v?.recordingRetentionDays ? String(v.recordingRetentionDays) : '',
      out: {
        enabled: !!o?.enabled, mobile: o?.mobile ?? true, landline: o?.landline ?? true, tollFree: o?.tollFree ?? true,
        international: !!o?.international, manualDial: o?.manualDial ?? 'supervisors', dialFormat: o?.dialFormat === 'csp' ? 'ddd' : o?.dialFormat ?? 'ddd', // o código da operadora agora é um campo próprio
        onlyBusinessHours: !!o?.onlyBusinessHours,
      },
      outCountries: (o?.countryCodes ?? []).join(', '), outBlocked: (o?.blockedPrefixes ?? []).join(', '),
      outHour: String(o?.maxPerAgentHour ?? 60), outConcurrent: String(o?.maxConcurrent ?? 10), outDay: String(o?.maxPerDay ?? 2000), outCsp: o?.csp ?? '', outDdd: o?.localDdd ?? '', outCallMin: String(o?.maxMinutesPerCall ?? 180), outDayMin: String(o?.maxMinutesPerDay ?? 10000), outBackup: o?.backupChannelId ?? '',
      ai: c?.settings.ai ?? DEFAULT_CHANNEL_AI, defaultDepartmentId: c?.settings.defaultDepartmentId ?? '', ivr: v?.ivr ?? [],
      ivrTimeoutSeconds: String(v?.ivrTimeoutSeconds ?? 6), identifyDocument: !!v?.identifyDocument, record: v?.record ?? true, maxWaitSeconds: String(v?.maxWaitSeconds ?? 600),
      overflowDepartmentId: v?.overflowDepartmentId ?? '', wrapUpSeconds: String(v?.wrapUpSeconds ?? 10), ringSeconds: String(v?.ringSeconds ?? 20),
      defaultQueueId: v?.defaultQueueId ?? '', priorityTags: v?.priority?.tags ?? [], repeatMinutes: v?.priority?.repeatMinutes ? String(v.priority.repeatMinutes) : '',
      openConversation: !!v?.priority?.openConversation,
    });
  }

  async function save() {
    if (!form) return;
    setError('');
    const numbers = parseNumbers(form.numbers);
    const settings = {
      defaultDepartmentId: form.defaultDepartmentId || null,
      intercom: form.intercom,
      ai: cleanChannelAi({ ...form.ai, autoReply: false }),
      ...(form.intercom ? {} : { trunk: {
        host: form.host.trim(), transport: form.transport, register: form.register,
        ...(form.port ? { port: num(form.port, form.transport === 'tls' ? 5061 : 5060) } : {}), ...(form.username.trim() ? { username: form.username.trim() } : {}),
        srtp: form.transport === 'tls' && form.srtp, allowedIps: list(form.allowedIps),
        ...(form.maxCalls.trim() ? { maxCalls: num(form.maxCalls, 30) } : {}),
        fromNumbers: numbers, callerIdMode: form.callerIdMode,
        ...(numbers.some((n) => n.number === form.fromNumber) ? { fromNumber: form.fromNumber } : {}),
      } }),
      voice: {
        ivr: form.ivr.filter((o) => o.departmentId).map((o) => ({ digit: o.digit, departmentId: o.departmentId, ...(o.queueId ? { queueId: o.queueId } : {}), priority: o.priority ?? 0 })),
        defaultQueueId: form.defaultQueueId || null,
        priority: {
          tags: form.priorityTags.filter((t) => t.tagId), repeatMinutes: num(form.repeatMinutes, 0), openConversation: form.openConversation,
        },
        ivrTimeoutSeconds: num(form.ivrTimeoutSeconds, 6), identifyDocument: form.identifyDocument, record: form.record, maxWaitSeconds: num(form.maxWaitSeconds, 600),
        overflowDepartmentId: form.overflowDepartmentId || null, wrapUpSeconds: num(form.wrapUpSeconds, 10), ringSeconds: num(form.ringSeconds, 20),
        slaSeconds: num(form.slaSeconds, 20), recordingRetentionDays: num(form.retention, 0),
        outbound: {
          ...form.out, countryCodes: list(form.outCountries), blockedPrefixes: list(form.outBlocked),
          maxPerAgentHour: num(form.outHour, 60), maxConcurrent: num(form.outConcurrent, 10), maxPerDay: num(form.outDay, 2000),
          maxMinutesPerCall: num(form.outCallMin, 180), maxMinutesPerDay: num(form.outDayMin, 10000),
          backupChannelId: form.outBackup || null,
          ...(form.outDdd.trim() ? { localDdd: form.outDdd.trim() } : {}),
          ...(form.out.dialFormat !== 'e164' && form.outCsp.trim() ? { csp: form.outCsp.trim() } : {}),
        },
      },
    };
    const secrets = form.sipPassword ? { sipPassword: form.sipPassword } : undefined;
    try {
      if (form.id) await api.patch(`/channels/${form.id}`, { name: form.name, active: form.active, settings, ...(secrets ? { secrets } : {}) });
      else await api.post('/channels', { type: 'voice', name: form.name, settings, ...(secrets ? { secrets } : {}) });
      setForm(null);
      load();
    } catch (e) { setError((e as Error).message); }
  }

  const usedDigits = new Set(form?.ivr.map((o) => o.digit));
  const nextDigit = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].find((d) => !usedDigits.has(d));

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Telefonia (PABX)" description="Linha da operadora, URA, filas por setor e gravação das chamadas."
        actions={<Button onClick={() => edit()}>+ Linha de telefone</Button>} />

      {status && !status.enabled && (
        <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
          O servidor de voz não está configurado nesta instalação (variáveis ARI_URL e ARI_PASSWORD). Veja “PABX virtual” no deploy/README.md.
        </div>
      )}
      {status?.enabled && (
        <div className={`rounded-lg px-4 py-3 text-sm ${status.connected ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-800'}`}>
          {status.connected ? 'Servidor de voz (Asterisk) conectado.' : 'Servidor de voz (Asterisk) sem conexão com o OmniDesk.'}
        </div>
      )}
      <ErrorText>{msg}</ErrorText>

      {items.map((c) => (
        <Card key={c.id} className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="font-medium">{c.name}</span>
              <Badge color="blue">{c.settings.intercom ? 'Interfone' : 'Telefone'}</Badge>
              {!c.active && <Badge color="red">Inativa</Badge>}
              {c.settings.voice?.record !== false && <Badge color="purple">Gravando</Badge>}
            </div>
            <Button variant="ghost" onClick={() => edit(c)}>Editar</Button>
          </div>
          {lines.filter((l) => l.channelId === c.id).map((l) => <LineSituation key={l.channelId} line={l} />)}
          <div className="grid gap-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600 md:grid-cols-2">
            {c.settings.intercom ? (
              <div className="md:col-span-2"><b>Página do interfone:</b>{' '}
                <a className="text-brand-600 hover:underline" target="_blank" rel="noreferrer" href={`/interfone/${c.publicKey}`}>Abrir interfone ↗</a></div>
            ) : (<>
            <div><b>Operadora:</b> {c.settings.trunk?.host ?? <span className="text-red-600">não configurada</span>}{c.settings.trunk?.port ? `:${c.settings.trunk.port}` : ''} ({c.settings.trunk?.transport ?? 'udp'})</div>
            <div><b>Usuário SIP:</b> {c.settings.trunk?.username || '—'} · <b>Senha:</b> {c.hasSipPassword ? 'configurada ✓' : 'não configurada'}</div>
            </>)}
            <div><b>Fila padrão:</b> {queueName(c.settings.voice?.defaultQueueId || c.settings.defaultDepartmentId)}</div>
            <div><b>Transbordo:</b> {c.settings.voice?.overflowDepartmentId ? `${deptName(c.settings.voice.overflowDepartmentId)} após ${c.settings.voice.maxWaitSeconds ?? 600}s` : `encerra após ${c.settings.voice?.maxWaitSeconds ?? 600}s`}</div>
            <div className="md:col-span-2"><b>URA:</b> {c.settings.voice?.ivr?.length
              ? c.settings.voice.ivr.map((o) => `${o.digit} → ${queueName(o.queueId || o.departmentId)}${o.priority ? ` (prioridade ${o.priority})` : ''}`).join(' · ')
              : 'sem menu (vai direto para a fila padrão)'}</div>
          </div>
          <div className="space-y-2">
            <div className="text-sm font-semibold text-slate-700">Áudios</div>
            <AudioList base={`/voice/channels/${c.id}`} labels={pick(c.prompts, (n) => !n.startsWith('posicao_'))} sent={c.settings.voice?.prompts ?? {}} onChange={() => { setMsg(''); load(); }} />
            <details>
              <summary className="cursor-pointer text-sm text-slate-600">Posição na fila (opcional): frases gravadas de 1 a 10</summary>
              <div className="mt-2">
                <AudioList base={`/voice/channels/${c.id}`} labels={pick(c.prompts, (n) => n.startsWith('posicao_'))} sent={c.settings.voice?.prompts ?? {}} onChange={() => { setMsg(''); load(); }} />
              </div>
            </details>
          </div>
        </Card>
      ))}
      {items.length === 0 && <p className="text-sm text-slate-500">Nenhuma linha de telefone ainda.</p>}

      <div id="ramais" className="scroll-mt-6 empty:hidden"><Extensions version={items} /></div>

      <Queues departments={departments} users={users} onChange={load} />

      <Skills departments={departments} users={users} onSaved={load} />

      {form && (
        <Modal open title={`${form.id ? 'Editar' : 'Nova'} linha de telefone`} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <div className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
            <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.intercom} onChange={(e) => setForm({ ...form, intercom: e.target.checked })} />
              Interfone: linha interna pelo navegador, sem operadora
            </label>
            {!form.intercom && (<>
            <div className="text-sm font-semibold text-slate-700">Operadora (tronco SIP)</div>
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2"><Field label="Servidor SIP" hint="Domínio ou IP informado pela operadora"><Input value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="sip.operadora.com.br" /></Field></div>
              <Field label="Porta"><Input value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} placeholder="5060" /></Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Usuário / conta SIP"><Input value={form.username} autoComplete="off" onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field>
              <Field label="Senha SIP" hint={form.hasSipPassword ? 'Deixe em branco para manter a atual.' : 'Guardada cifrada.'}>
                <Input type="password" autoComplete="new-password" value={form.sipPassword} onChange={(e) => setForm({ ...form, sipPassword: e.target.value })} />
              </Field>
            </div>
            <div className="flex items-center gap-6 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={form.register} onChange={(e) => setForm({ ...form, register: e.target.checked })} /> Registrar na operadora</label>
              <label className="flex items-center gap-2">Transporte
                <Select className="w-24 py-1" value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value as Transport })}>
                  <option value="udp">UDP</option><option value="tcp">TCP</option><option value="tls">TLS</option>
                </Select>
              </label>
              {form.transport === 'tls' && (
                <label className="flex items-center gap-2"><input type="checkbox" checked={form.srtp} onChange={(e) => setForm({ ...form, srtp: e.target.checked })} /> Áudio criptografado (SRTP)</label>
              )}
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <Field label="IPs da operadora" hint="Só esses IPs (e o servidor acima) podem mandar chamadas. Separe por vírgula; aceita faixa (ex.: 200.1.2.0/24).">
                  <Input value={form.allowedIps} onChange={(e) => setForm({ ...form, allowedIps: e.target.value })} placeholder="200.1.2.3, 200.1.2.0/24" />
                </Field>
              </div>
              <Field label="Linhas (canais)" hint="Chamadas simultâneas contratadas"><Input value={form.maxCalls} onChange={(e) => setForm({ ...form, maxCalls: e.target.value })} placeholder="30" /></Field>
            </div>
            </>)}

            <div className="text-sm font-semibold text-slate-700">URA (menu de teclas)</div>
            {form.ivr.map((o, i) => (
              <div key={i} className="flex items-center gap-2">
                <Select className="w-20" value={o.digit} onChange={(e) => setForm({ ...form, ivr: form.ivr.map((x, j) => (j === i ? { ...x, digit: e.target.value } : x)) })}>
                  {['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((d) => <option key={d} value={d} disabled={d !== o.digit && usedDigits.has(d)}>{d}</option>)}
                </Select>
                <Select value={o.queueId || o.departmentId} onChange={(e) => setForm({ ...form, ivr: form.ivr.map((x, j) => (j === i ? { ...x, ...target(e.target.value) } : x)) })}>
                  <option value="">Fila...</option>
                  {queues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
                </Select>
                <Select className="w-36" title="Prioridade na fila" value={String(o.priority ?? 0)}
                  onChange={(e) => setForm({ ...form, ivr: form.ivr.map((x, j) => (j === i ? { ...x, priority: Number(e.target.value) } : x)) })}>
                  {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((p) => <option key={p} value={p}>{p ? `Prioridade ${p}` : 'Prioridade normal'}</option>)}
                </Select>
                <button className="text-xl text-slate-400 hover:text-red-600" aria-label="Remover" onClick={() => setForm({ ...form, ivr: form.ivr.filter((_, j) => j !== i) })}>×</button>
              </div>
            ))}
            {nextDigit && <Button variant="secondary" onClick={() => setForm({ ...form, ivr: [...form.ivr, { digit: nextDigit, departmentId: '', priority: 0 }] })}>+ Opção</Button>}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Fila padrão" hint="Sem tecla ou sem URA">
                <Select value={form.defaultQueueId || form.defaultDepartmentId}
                  onChange={(e) => { const t = target(e.target.value); setForm({ ...form, defaultDepartmentId: t.departmentId, defaultQueueId: t.queueId ?? '' }); }}>
                  <option value="">Primeiro setor da lista</option>
                  {queues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
                </Select>
              </Field>
              <Field label="Espera pela tecla (s)"><Input value={form.ivrTimeoutSeconds} onChange={(e) => setForm({ ...form, ivrTimeoutSeconds: e.target.value })} /></Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={form.identifyDocument} onChange={(e) => setForm({ ...form, identifyDocument: e.target.checked })} />
              <span>Pedir CPF/CNPJ antes do menu para identificar o cliente
                <span className="block text-xs text-slate-500">Só para números não reconhecidos. Precisa do áudio &quot;Pedido do documento&quot;; o cliente digita e tecla #. O atendente vê o cliente identificado na conversa.</span></span>
            </label>

            <ChannelAiFields voice value={form.ai} onChange={(ai) => setForm({ ...form, ai })} />

            <div className="text-sm font-semibold text-slate-700">Quem passa na frente na fila</div>
            {form.priorityTags.map((t, i) => (
              <div key={i} className="flex items-center gap-2">
                <Select value={t.tagId} onChange={(e) => setForm({ ...form, priorityTags: form.priorityTags.map((x, j) => (j === i ? { ...x, tagId: e.target.value } : x)) })}>
                  <option value="">Etiqueta de cliente...</option>
                  {tags.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </Select>
                <div className="w-40 shrink-0">
                  <Select aria-label="Prioridade" value={t.priority} onChange={(e) => setForm({ ...form, priorityTags: form.priorityTags.map((x, j) => (j === i ? { ...x, priority: Number(e.target.value) } : x)) })}>
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((p) => <option key={p} value={p}>Prioridade {p}</option>)}
                  </Select>
                </div>
                <button className="text-xl text-slate-400 hover:text-red-600" aria-label="Remover" onClick={() => setForm({ ...form, priorityTags: form.priorityTags.filter((_, j) => j !== i) })}>×</button>
              </div>
            ))}
            <Button variant="secondary" disabled={!tags.length} onClick={() => setForm({ ...form, priorityTags: [...form.priorityTags, { tagId: '', priority: 5 }] })}>
              {tags.length ? '+ Etiqueta com prioridade' : 'Crie etiquetas de cliente para priorizar'}
            </Button>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Voltou a ligar em até (min)" hint="Quem desistiu há pouco sobe um nível; 0 = não"><Input value={form.repeatMinutes} onChange={(e) => setForm({ ...form, repeatMinutes: e.target.value })} placeholder="0" /></Field>
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input type="checkbox" checked={form.openConversation} onChange={(e) => setForm({ ...form, openConversation: e.target.checked })} />
                Sobe quem já tem atendimento aberto
              </label>
            </div>

            <div className="text-sm font-semibold text-slate-700">Tempos da linha</div>
            <p className="-mt-3 text-xs text-slate-500">Valem para as filas que não definirem os próprios.</p>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Toque no ramal (s)" hint="Depois passa ao próximo"><Input value={form.ringSeconds} onChange={(e) => setForm({ ...form, ringSeconds: e.target.value })} /></Field>
              <Field label="Pós-atendimento (s)" hint="Antes da próxima"><Input value={form.wrapUpSeconds} onChange={(e) => setForm({ ...form, wrapUpSeconds: e.target.value })} /></Field>
              <Field label="Espera máxima (s)"><Input value={form.maxWaitSeconds} onChange={(e) => setForm({ ...form, maxWaitSeconds: e.target.value })} /></Field>
            </div>
            <Field label="Depois da espera máxima">
              <Select value={form.overflowDepartmentId} onChange={(e) => setForm({ ...form, overflowDepartmentId: e.target.value })}>
                <option value="">Tocar o aviso “sem atendimento” e encerrar</option>
                {departments.map((d) => <option key={d.id} value={d.id}>Transbordar para {d.name}</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Meta de atendimento (s)" hint="Nível de serviço: atendidas até este tempo"><Input value={form.slaSeconds} onChange={(e) => setForm({ ...form, slaSeconds: e.target.value })} /></Field>
              <Field label="Guardar gravações por (dias)" hint="Vazio = para sempre. Depois disso o áudio é apagado."><Input value={form.retention} onChange={(e) => setForm({ ...form, retention: e.target.value })} placeholder="365" /></Field>
              <div className="col-span-2 empty:hidden"><ShortRetention days={[Number(form.retention)]} /></div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.record} onChange={(e) => setForm({ ...form, record: e.target.checked })} />
              Gravar chamadas atendidas (o cliente ouve o aviso de gravação antes de falar com um atendente)
            </label>

            <div className="text-sm font-semibold text-slate-700">Ligações de saída (botão Ligar)</div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.out.enabled} onChange={(e) => setForm({ ...form, out: { ...form.out, enabled: e.target.checked } })} />
              Atendentes podem ligar para clientes por esta linha
            </label>
            {form.out.enabled && (
              <>
                <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                  {([['mobile', 'Celular'], ['landline', 'Fixo'], ['tollFree', '0800 / 0300'], ['international', 'Internacional']] as const).map(([k, label]) => (
                    <label key={k} className="flex items-center gap-2"><input type="checkbox" checked={form.out[k]} onChange={(e) => setForm({ ...form, out: { ...form.out, [k]: e.target.checked } })} /> {label}</label>
                  ))}
                </div>
                {form.out.international && (
                  <Field label="Países liberados (DDI)" hint="Ex.: 1, 351. Obrigatório: só esses países (é nas ligações para fora que acontece a fraude de tarifação).">
                    <Input value={form.outCountries} onChange={(e) => setForm({ ...form, outCountries: e.target.value })} />
                  </Field>
                )}
                <div className="grid grid-cols-3 gap-3">
                  <Field label="Por atendente/hora"><Input value={form.outHour} onChange={(e) => setForm({ ...form, outHour: e.target.value })} /></Field>
                  <Field label="Ao mesmo tempo"><Input value={form.outConcurrent} onChange={(e) => setForm({ ...form, outConcurrent: e.target.value })} /></Field>
                  <Field label="Por dia (empresa)"><Input value={form.outDay} onChange={(e) => setForm({ ...form, outDay: e.target.value })} /></Field>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Duração máxima (min)" hint="A ligação cai ao passar disso. 0 = sem limite"><Input value={form.outCallMin} onChange={(e) => setForm({ ...form, outCallMin: e.target.value })} /></Field>
                  <Field label="Minutos em 24 h (empresa)" hint="0 = sem limite"><Input value={form.outDayMin} onChange={(e) => setForm({ ...form, outDayMin: e.target.value })} /></Field>
                </div>
                {items.some((c) => c.id !== form.id && c.settings.trunk?.host) && (
                  <Field label="Linha reserva" hint="Se a operadora desta linha falhar, a ligação sai por esta outra (o cliente vê o número dela)">
                    <Select value={form.outBackup} onChange={(e) => setForm({ ...form, outBackup: e.target.value })}>
                      <option value="">Nenhuma</option>
                      {items.filter((c) => c.id !== form.id && c.settings.trunk?.host).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </Select>
                  </Field>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Digitar número livre" hint="Ligar para o contato da conversa é sempre permitido">
                    <Select value={form.out.manualDial} onChange={(e) => setForm({ ...form, out: { ...form.out, manualDial: e.target.value as Form['out']['manualDial'] } })}>
                      <option value="nobody">Ninguém</option><option value="supervisors">Só supervisores</option><option value="everyone">Todos</option>
                    </Select>
                  </Field>
                  <Field label="Formato que a operadora espera">
                    <Select value={form.out.dialFormat} onChange={(e) => setForm({ ...form, out: { ...form.out, dialFormat: e.target.value as Form['out']['dialFormat'] } })}>
                      <option value="ddd">DDD + número (11988887777)</option><option value="zero_ddd">0 + DDD + número</option>
                      <option value="e164">+55 11 98888-7777</option>
                    </Select>
                  </Field>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="DDD local" hint="Quem digitar o número sem DDD liga para este.">
                    <Input inputMode="numeric" maxLength={2} value={form.outDdd} onChange={(e) => setForm({ ...form, outDdd: e.target.value })} placeholder="11" />
                  </Field>
                  {form.out.dialFormat !== 'e164' && (
                    <Field label="Operadora de longa distância" hint={form.outDdd.trim() ? 'Código (ex.: 15, 21, 41). Entra sozinho em ligação para outro DDD ou país.' : 'Código (ex.: 15, 21, 41). Sem o DDD local, vai em todas as ligações.'}>
                      <Input inputMode="numeric" maxLength={2} value={form.outCsp} onChange={(e) => setForm({ ...form, outCsp: e.target.value })} placeholder="Nenhuma" />
                    </Field>
                  )}
                </div>
                {!form.intercom && (
                  <>
                    <Field label="Números de saída" hint="O que o cliente vê. Um por linha, do jeito que a operadora pede; depois da vírgula, um nome para você reconhecer. Vazio = a operadora decide.">
                      <Textarea rows={3} value={form.numbers} onChange={(e) => setForm({ ...form, numbers: e.target.value })} placeholder={'5133330001, Geral\n5133330002, Cobrança'} />
                    </Field>
                    {!!form.numbers.trim() && (
                      <div className="grid grid-cols-2 gap-3">
                        <Field label="Número padrão" hint="Para os ramais sem número próprio. Dê um número a cada ramal em “Ramais e número de saída”.">
                          <Select value={form.fromNumber} onChange={(e) => setForm({ ...form, fromNumber: e.target.value })}>
                            <option value="">Nenhum (a operadora decide)</option>
                            {parseNumbers(form.numbers).map((n, i) => <option key={i} value={n.number}>{n.number}{n.label ? ` · ${n.label}` : ''}</option>)}
                          </Select>
                        </Field>
                        <Field label="Como a operadora lê o número" hint="Se o cliente continuar vendo outro número, troque aqui ou pergunte à operadora.">
                          <Select value={form.callerIdMode} onChange={(e) => setForm({ ...form, callerIdMode: e.target.value as Form['callerIdMode'] })}>
                            <option value="pai">Ao lado da conta (mais comum)</option>
                            <option value="from">No lugar da conta</option>
                          </Select>
                        </Field>
                      </div>
                    )}
                  </>
                )}
                <Field label="Prefixos bloqueados" hint="Ex.: 11 4004 (números que começam assim). 0500 e 0900 já são bloqueados sempre.">
                  <Input value={form.outBlocked} onChange={(e) => setForm({ ...form, outBlocked: e.target.value })} />
                </Field>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={form.out.onlyBusinessHours} onChange={(e) => setForm({ ...form, out: { ...form.out, onlyBusinessHours: e.target.checked } })} />
                  Só no horário de atendimento
                </label>
              </>
            )}
            {form.id && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Linha ativa
              </label>
            )}
            <ErrorText>{error}</ErrorText>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Habilidade de cada atendente por setor: na fila, quem tem nota maior recebe a chamada primeiro. */
function Skills({ departments, users, onSaved }: { departments: Department[]; users: UserRow[]; onSaved(): void }) {
  const [error, setError] = useState('');
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? '...';

  async function set(deptId: string, userId: string, skill: number) {
    setError('');
    try { await api.put(`/voice/departments/${deptId}/skills`, { userId, skill }); onSaved(); } catch (e) { setError((e as Error).message); }
  }

  return (
    <Card className="space-y-3 p-5">
      <div>
        <h2 className="font-semibold">Habilidade por setor</h2>
        <p className="text-xs text-slate-500">De 1 a 10, usada pelas filas que distribuem por “maior habilidade” e seguem os membros do setor (definidos em Setores).</p>
      </div>
      {departments.map((d) => (
        <div key={d.id}>
          <div className="text-sm font-medium">{d.name}</div>
          {d.memberIds.length === 0 && <div className="text-xs text-slate-500">Sem membros.</div>}
          <div className="mt-1 flex flex-wrap gap-2">
            {d.memberIds.map((uid) => (
              <label key={uid} className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2 py-1 text-xs">
                {name(uid)}
                <select className="rounded border border-slate-300 bg-white px-1" value={d.voiceSkills?.[uid] ?? 5} onChange={(e) => set(d.id, uid, Number(e.target.value))}>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            ))}
          </div>
        </div>
      ))}
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
