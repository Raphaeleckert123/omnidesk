'use client';
import { useEffect, useState } from 'react';
import { Button, Card, ErrorText, Field, Input, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';

type Kind = 'image' | 'audio' | 'video' | 'document';
interface Policy { files: { maxMB: number; perMinute: number; dailyMB: number; allow: Kind[] }; links: { mode: 'off' | 'whitelist'; domains: string[] } }
const KINDS: [Kind, string][] = [['image', 'Imagens'], ['audio', 'Áudios'], ['video', 'Vídeos'], ['document', 'Documentos']];

/** Proteção da entrada dos canais: limites de arquivos por cliente e lista de links permitidos nas mensagens recebidas. */
export function InboundGuardCard() {
  const [p, setP] = useState<Policy | null>(null);
  const [domains, setDomains] = useState('');
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { api.get<Policy>('/settings/inbound').then((r) => { setP(r); setDomains(r.links.domains.join('\n')); }).catch(() => {}); }, []);
  if (!p) return null;
  const num = (k: 'maxMB' | 'perMinute' | 'dailyMB', max: number) => (
    <Input type="number" min={k === 'maxMB' ? 1 : 0} max={max} value={p.files[k]} onChange={(e) => setP({ ...p, files: { ...p.files, [k]: Math.min(max, Math.max(0, Number(e.target.value) || 0)) } })} />
  );
  async function save() {
    setErr(''); setSaved(false);
    try {
      const r = await api.put<Policy>('/settings/inbound', {
        maxMB: Math.max(1, p!.files.maxMB), perMinute: p!.files.perMinute, dailyMB: p!.files.dailyMB, allow: p!.files.allow,
        linksMode: p!.links.mode, domains: domains.split(/[\s,;]+/).filter(Boolean),
      });
      setP(r); setDomains(r.links.domains.join('\n')); setSaved(true);
    } catch (e) { setErr((e as Error).message); }
  }
  return (
    <Card className="mb-4 space-y-4 p-5">
      <div>
        <h2 className="font-semibold">Proteção da entrada (arquivos e links)</h2>
        <p className="text-sm text-slate-500">Vale para tudo que os clientes enviam, em qualquer canal. Arquivos com vírus em camadas, programas, macros, PDF com JavaScript e planilhas perigosas são sempre recusados.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Tamanho máximo (MB)" hint="Por arquivo, até 16.">{num('maxMB', 16)}</Field>
        <Field label="Arquivos por minuto" hint="De um mesmo cliente. 0 = sem limite.">{num('perMinute', 1000)}</Field>
        <Field label="Megabytes por dia" hint="De um mesmo cliente. 0 = sem limite.">{num('dailyMB', 100000)}</Field>
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <span className="font-medium">Tipos aceitos dos clientes:</span>
        {KINDS.map(([k, label]) => (
          <label key={k} className="flex items-center gap-1">
            <input type="checkbox" checked={p.files.allow.includes(k)} onChange={(e) => setP({ ...p, files: { ...p.files, allow: e.target.checked ? [...p.files.allow, k] : p.files.allow.filter((x) => x !== k) } })} /> {label}
          </label>
        ))}
      </div>
      <Field label="Links nas mensagens recebidas" hint="Com a lista ligada, qualquer link fora dela é trocado por “[link removido]” e o atendente é avisado. Encurtadores (bit.ly...) e links com IP também saem.">
        <Select value={p.links.mode} onChange={(e) => setP({ ...p, links: { ...p.links, mode: e.target.value as Policy['links']['mode'] } })}>
          <option value="off">Livre: não mexer nos links</option>
          <option value="whitelist">Só os domínios da lista abaixo</option>
        </Select>
      </Field>
      {p.links.mode === 'whitelist' && (
        <Field label="Domínios permitidos" hint="Um por linha (ex.: suaempresa.com.br). Os subdomínios também valem.">
          <Textarea rows={5} value={domains} onChange={(e) => setDomains(e.target.value)} placeholder={'suaempresa.com.br\nparceiro.com'} />
        </Field>
      )}
      <ErrorText>{err}</ErrorText>
      <div className="flex items-center gap-3"><Button onClick={save}>Salvar</Button>{saved && <span className="text-sm text-green-600">Salvo</span>}</div>
    </Card>
  );
}
