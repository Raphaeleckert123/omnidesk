'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Select } from '@/components/ui';
import { api, ApiError } from '@/lib/api';

interface Provider { id: string; label: string; endpoint?: string; region?: string; pathStyle: boolean; hint: string }
interface Dest { type: 'none' | 's3'; provider?: string; endpoint?: string; region?: string; bucket?: string; prefix?: string; accessKey?: string; pathStyle?: boolean; keepDays?: number }
interface Settings {
  ageRecipient: string | null; includeMedia: boolean; includeLogs: boolean; hour: number; keepDays: number;
  destination: Dest; hasDestinationSecret: boolean; providers: Provider[];
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Não consegui completar. Tente de novo.');

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export function BackupSettings({ onSaved }: { onSaved(): void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState(false);
  const [identity, setIdentity] = useState('');

  const load = useCallback(() => api.get<Settings>('/backups/settings').then((d) => { setS(d); setForm(d); }).catch((e) => setError(msg(e))), []);
  useEffect(() => { load(); }, [load]);
  if (!s || !form) return error ? <ErrorText>{error}</ErrorText> : null;

  const d = form.destination;
  const cloud = d.type === 's3';
  const set = (p: Partial<Settings>) => setForm({ ...form, ...p });
  const setD = (p: Partial<Dest>) => setForm({ ...form, destination: { ...d, ...p } });
  const prov = s.providers.find((p) => p.id === d.provider);

  function pickProvider(id: string) {
    const p = s!.providers.find((x) => x.id === id);
    setD({ provider: id, endpoint: p?.endpoint ?? '', region: p?.region ?? d.region, pathStyle: p?.pathStyle ?? true });
  }

  async function run(what: string, fn: () => Promise<void>) {
    setBusy(what); setError(''); setNote('');
    try { await fn(); } catch (e) { setError(msg(e)); } finally { setBusy(''); }
  }

  const body = () => ({
    ageRecipient: form!.ageRecipient || null, includeMedia: form!.includeMedia, includeLogs: form!.includeLogs,
    hour: Number(form!.hour), keepDays: Number(form!.keepDays),
    destination: cloud ? { ...d, keepDays: Number(d.keepDays ?? 30) } : { type: 'none' },
    ...(secret ? { destinationSecret: secret } : {}),
  });
  const save = () => run('save', async () => {
    await api.put('/backups/settings', body()); setSecret(''); await load(); onSaved(); setNote('Configuração salva.');
  });
  const test = () => run('test', async () => {
    await api.put('/backups/settings', body()); setSecret(''); await load();
    const r = await api.post<{ ok: boolean; error?: string }>('/backups/settings/test', {});
    if (r.ok) setNote('Conexão com a nuvem funcionando: gravou, leu e apagou um arquivo de teste.');
    else setError(`A nuvem recusou: ${r.error}`);
  });
  const keypair = () => run('key', async () => {
    if (form.ageRecipient && !window.confirm('Já existe uma chave. Gerar outra faz os próximos backups usarem a nova; os antigos só abrem com a chave antiga. Continuar?')) return;
    const r = await api.post<{ recipient: string; identity: string }>('/backups/settings/keypair', {});
    setIdentity(r.identity); set({ ageRecipient: r.recipient });
    download('omnidesk-backup.key', `${r.identity}\n`);
  });

  return (
    <Card className="space-y-5 p-4">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center justify-between text-left">
        <span>
          <span className="block font-semibold">Configurações do backup</span>
          <span className="block text-xs text-slate-500">
            O que entra, criptografia, horário e destino na nuvem
            {' · '}{s.destination.type === 's3' ? `nuvem: ${s.destination.bucket}` : 'só neste servidor'}
          </span>
        </span>
        <span className="text-sm text-blue-700">{open ? 'Fechar' : 'Configurar'}</span>
      </button>

      {open && (
        <div className="space-y-5">
          <ErrorText>{error}</ErrorText>
          {note && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800">{note}</p>}

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">O que entra no backup</h3>
            <p className="text-xs text-slate-500">
              Sempre: o banco de dados (conversas, clientes, configurações e as chaves de API e tokens dos canais, que ficam cifrados nele)
              e o arquivo de chaves do servidor (<code>.env</code>, só em backup cifrado). A aplicação não entra: ela volta do GitHub com o atualizador.
            </p>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.includeMedia} onChange={(e) => set({ includeMedia: e.target.checked })} /> Anexos (fotos, áudios, documentos e gravações de chamadas)</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.includeLogs} onChange={(e) => set({ includeLogs: e.target.checked })} /> Logs e trilha de auditoria em CSV</label>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Criptografia</h3>
            <p className="text-xs text-slate-500">
              Os arquivos saem cifrados com a chave pública; só a chave privada abre. Guarde a privada <strong>fora do servidor</strong> (cofre de senhas e uma cópia offline):
              sem ela o backup não pode ser restaurado, e o OmniDesk não guarda uma cópia.
            </p>
            <Field label="Chave pública (age1...)">
              <Input value={form.ageRecipient ?? ''} onChange={(e) => set({ ageRecipient: e.target.value.trim() })} placeholder="age1..." spellCheck={false} />
            </Field>
            <Button variant="secondary" onClick={keypair} disabled={busy === 'key'}>Gerar par de chaves e baixar a privada</Button>
            {identity && (
              <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                O arquivo <code>omnidesk-backup.key</code> foi baixado. Esta é a única vez que a chave privada aparece: guarde-o agora fora do servidor
                e clique em &quot;Salvar&quot; abaixo para passar a usar a chave pública.
              </p>
            )}
          </section>

          <section className="grid gap-3 sm:grid-cols-2">
            <Field label="Horário do backup diário (hora do servidor)">
              <Select value={form.hour} onChange={(e) => set({ hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
              </Select>
            </Field>
            <Field label="Guardar neste servidor por (dias)">
              <Input type="number" min={1} max={365} value={form.keepDays} onChange={(e) => set({ keepDays: Number(e.target.value) })} />
            </Field>
          </section>

          <section className="space-y-3">
            <h3 className="text-sm font-semibold">Enviar para a nuvem</h3>
            <Field label="Destino">
              <Select value={cloud ? 's3' : 'none'} onChange={(e) => setD(e.target.value === 's3' ? { type: 's3', provider: d.provider ?? 'aws', ...(!d.provider && s.providers[0] ? { endpoint: s.providers[0].endpoint, region: s.providers[0].region, pathStyle: s.providers[0].pathStyle } : {}) } : { type: 'none' })}>
                <option value="none">Só neste servidor</option>
                <option value="s3">Armazenamento na nuvem (compatível com S3)</option>
              </Select>
            </Field>
            {cloud && (
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Serviço" hint={prov?.hint}>
                    <Select value={d.provider ?? 'other'} onChange={(e) => pickProvider(e.target.value)}>
                      {s.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                    </Select>
                  </Field>
                  <Field label="Região"><Input value={d.region ?? ''} onChange={(e) => setD({ region: e.target.value.trim() })} /></Field>
                </div>
                <Field label="Endereço do serviço" hint="Troque {region} / {account} pelos dados da sua conta."><Input value={d.endpoint ?? ''} onChange={(e) => setD({ endpoint: e.target.value.trim() })} spellCheck={false} /></Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Bucket"><Input value={d.bucket ?? ''} onChange={(e) => setD({ bucket: e.target.value.trim() })} /></Field>
                  <Field label="Pasta dentro do bucket (opcional)"><Input value={d.prefix ?? ''} onChange={(e) => setD({ prefix: e.target.value.trim() })} placeholder="omnidesk" /></Field>
                  <Field label="Access key"><Input value={d.accessKey ?? ''} onChange={(e) => setD({ accessKey: e.target.value.trim() })} autoComplete="off" /></Field>
                  <Field label="Secret key" hint={s.hasDestinationSecret ? 'Já salva (cifrada). Deixe em branco para manter.' : undefined}>
                    <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder={s.hasDestinationSecret ? '••••••••' : ''} />
                  </Field>
                  <Field label="Guardar na nuvem por (dias, 0 = para sempre)"><Input type="number" min={0} max={3650} value={d.keepDays ?? 30} onChange={(e) => setD({ keepDays: Number(e.target.value) })} /></Field>
                </div>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.pathStyle ?? true} onChange={(e) => setD({ pathStyle: e.target.checked })} /> Endereço no estilo caminho (deixe ligado, exceto Amazon S3 e DigitalOcean)</label>
                <p className="text-xs text-slate-500">Crie uma chave de acesso só com permissão de gravar e apagar neste bucket. Só backups cifrados são enviados.</p>
              </div>
            )}
          </section>

          <div className="flex flex-wrap gap-2">
            <Button onClick={save} disabled={!!busy}>{busy === 'save' ? 'Salvando...' : 'Salvar'}</Button>
            {cloud && <Button variant="secondary" onClick={test} disabled={!!busy}>{busy === 'test' ? 'Testando...' : 'Salvar e testar destino'}</Button>}
            {s.destination.type === 's3' && <Badge color="green">Nuvem ativa</Badge>}
          </div>
        </div>
      )}
    </Card>
  );
}
