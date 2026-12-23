'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, PageHeader } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { dateTime, timeAgo } from '@/lib/format';
import { BackupSettings } from './settings';

type Status = 'requested' | 'running' | 'ok' | 'failed';
interface Run {
  id: string; status: Status; trigger: 'scheduled' | 'manual'; label: string | null;
  encrypted: boolean | null; keysIncluded: boolean | null; appVersion: string | null;
  components: { name: string; bytes: number }[]; totalBytes: number; error: string | null;
  /** Anexos copiados neste backup e o total que ele usa (null = backup antigo ou sem anexos). */
  media: { newBytes: number; allBytes: number } | null;
  createdAt: string; startedAt: string | null; finishedAt: string | null; available: boolean | null; stalled: boolean;
  upload: { status: 'pending' | 'uploading' | 'done' | 'failed' | 'expired'; attempts: number; error: string | null; at: string | null; nextAt: string | null; remote: string | null } | null;
}
interface Continuous {
  on: boolean; days: number; from: string | null; until: string | null; makingBase: boolean; encrypted: boolean; error: string | null; stopped: boolean;
  cloud: { until: string | null; error: string | null; media: { pending: number; complete: boolean; error: string | null } | null } | null;
}
interface Data { runs: Run[]; lastOk: Run | null; lastUploaded: Run | null; continuous: Continuous | null }

const UP: Record<string, { label: string; color: 'gray' | 'blue' | 'green' | 'red' }> = {
  pending: { label: 'Na fila para a nuvem', color: 'gray' }, uploading: { label: 'Enviando', color: 'blue' },
  done: { label: 'Na nuvem', color: 'green' }, failed: { label: 'Falhou o envio', color: 'red' }, expired: { label: 'Apagado da nuvem (prazo)', color: 'gray' },
};

const STATUS: Record<Status, { label: string; color: 'gray' | 'blue' | 'green' | 'red' }> = {
  requested: { label: 'Na fila', color: 'gray' }, running: { label: 'Fazendo', color: 'blue' },
  ok: { label: 'Concluído', color: 'green' }, failed: { label: 'Falhou', color: 'red' },
};
const PART: Record<string, string> = { database: 'Conversas e dados', media: 'Anexos', keys: 'Chaves', logs: 'Logs', app: 'Aplicação (antigo)' };

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0).replace('.', ',')} ${units[i]}`;
}

function ago(iso: string) {
  const t = timeAgo(iso);
  if (t === 'agora') return 'Agora há pouco';
  return /\d (min|h)$/.test(t) ? `Há ${t}` : `Em ${t}`;
}

/** Cópia contínua do banco: até onde dá para voltar e quanto se perderia se o servidor morresse agora. */
function ContinuousCard({ c }: { c: Continuous }) {
  const lag = (iso: string | null | undefined) => (iso ? Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000)) : Infinity);
  const local = lag(c.until);
  const cloud = lag(c.cloud?.until);
  const state = !c.on ? { label: 'Desligada', color: 'gray' as const }
    : c.stopped ? { label: 'Parada', color: 'red' as const }
      : !c.from ? { label: c.error ? 'Com problema' : 'Começando', color: c.error ? 'red' as const : 'blue' as const }
        : c.error || local > 5 || c.cloud?.error || c.cloud?.media?.error ? { label: 'Com atraso ou aviso', color: 'yellow' as const }
          : !Number.isFinite(cloud) ? { label: 'Só neste servidor', color: 'yellow' as const } : { label: 'Em dia', color: 'green' as const };
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Cópia contínua do banco</h2>
        <Badge color={state.color}>{state.label}</Badge>
      </div>
      {!c.on ? (
        <p className="mt-1 text-sm text-slate-600">Ligada, ela guarda cada mudança do banco e permite voltar a um instante escolhido. Para ligar, tire <code>BACKUP_CONTINUOUS=false</code> do <code>.env</code> do servidor.</p>
      ) : (
        <>
          <p className="mt-1 text-sm text-slate-600">
            {c.from && c.until
              ? <>Dá para voltar as conversas e os cadastros a qualquer instante entre <strong>{dateTime(c.from)}</strong> e <strong>{dateTime(c.until)}</strong>.</>
              : 'Fazendo a primeira cópia-base do banco. Quando terminar, dá para voltar a qualquer instante dali em diante.'}
          </p>
          <p className="mt-1 text-sm text-slate-600">
            {Number.isFinite(cloud)
              ? <>Se o servidor morrer agora, a nuvem tem tudo até {cloud < 1 ? 'menos de um minuto atrás' : cloud === 1 ? '1 minuto atrás' : `${cloud} minutos atrás`}
                {c.cloud?.media?.complete && !c.cloud.media.error && (c.cloud.media.pending ? <>, menos {c.cloud.media.pending} {c.cloud.media.pending === 1 ? 'anexo que está' : 'anexos que estão'} a caminho</> : <>, inclusive os anexos e gravações</>)}.
                {c.cloud?.media && !c.cloud.media.complete && ' Os anexos e gravações antigos vão no próximo backup.'}</>
              : 'Ainda não protege contra a perda do servidor: a cópia fica só no disco dele. Configure um destino na nuvem acima.'}
          </p>
          {c.stopped && <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">O serviço não dá sinal há mais de 3 minutos. Confira com <code>omni ps wal</code> e <code>omni logs wal</code>.</p>}
          {!c.stopped && c.error && <p role="alert" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">No servidor: {c.error}.</p>}
          {c.cloud?.error && <p role="alert" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Na nuvem: {c.cloud.error}.</p>}
          {c.cloud?.media?.error && <p role="alert" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Anexos que chegaram depois do último backup não estão indo para a nuvem: {c.cloud.media.error}.</p>}
          <p className="mt-2 text-xs text-slate-500">Guarda os últimos {c.days} dias. Para voltar: <code>sh deploy/restore.sh --momento &quot;2026-12-15 14:29&quot;</code>. Os anexos vão no backup diário e, com a nuvem configurada, também um a um assim que chegam.</p>
        </>
      )}
    </Card>
  );
}

export default function BackupsPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.get<Data>('/backups').then((d) => { setData(d); setError(''); }).catch((e) => {
    setError(e instanceof ApiError && e.status === 403 ? 'Os backups do servidor são gerenciados pelo administrador da plataforma.' : 'Não consegui carregar os backups.');
  }), []);

  useEffect(() => { load(); }, [load]);
  const pending = data?.runs.some((r) => r.status === 'requested' || r.status === 'running' || r.upload?.status === 'pending' || r.upload?.status === 'uploading');
  const [busyUp, setBusyUp] = useState('');
  async function resend(id: string) {
    setBusyUp(id);
    try { await api.post(`/backups/${id}/upload`, {}); await load(); } catch { setError('Não consegui pedir o reenvio.'); } finally { setBusyUp(''); }
  }
  // Enquanto há backup na fila ou rodando, atualiza a cada 5 segundos; parado, a cada 30 (a cópia contínua anda sozinha).
  useEffect(() => {
    const t = setInterval(load, pending ? 5000 : 30_000);
    return () => clearInterval(t);
  }, [pending, load]);

  async function backupNow() {
    setBusy(true);
    try {
      await api.post('/backups', {});
      await load();
    } catch {
      setError('Não consegui pedir o backup. Tente de novo.');
    } finally {
      setBusy(false);
    }
  }

  const last = data?.lastOk;
  const lastAgeH = last?.finishedAt ? (Date.now() - new Date(last.finishedAt).getTime()) / 3_600_000 : Infinity;

  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader
        title="Backups"
        description="Cópia do que não dá para reconstruir: banco de dados (com as chaves de API e dos canais), chaves de criptografia e anexos. A aplicação volta do GitHub. Roda todo dia sozinho e pode ser enviada para a nuvem; aqui você configura, acompanha e pode fazer um agora."
        actions={data && <Button onClick={backupNow} disabled={busy || !!pending}>{pending ? 'Backup em andamento...' : 'Fazer backup agora'}</Button>}
      />
      <ErrorText>{error}</ErrorText>
      {data && <BackupSettings onSaved={load} />}

      {data && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Card className="p-4">
            <div className="text-xs text-slate-500">Último backup concluído</div>
            <div className="mt-1 text-lg font-semibold">{last?.finishedAt ? ago(last.finishedAt) : 'Nenhum ainda'}</div>
            {last && <div className="text-xs text-slate-500">{dateTime(last.finishedAt)} · {size(last.totalBytes)}</div>}
          </Card>
          <Card className="p-4">
            <div className="text-xs text-slate-500">Criptografia</div>
            <div className="mt-1 text-lg font-semibold">{last ? (last.encrypted ? 'Cifrado' : 'Sem criptografia') : '—'}</div>
            <div className="text-xs text-slate-500">{last ? (last.keysIncluded ? 'Chaves incluídas no backup' : 'Chaves fora do backup') : ''}</div>
          </Card>
          <Card className="p-4">
            <div className="text-xs text-slate-500">Cópia na nuvem</div>
            <div className="mt-1 text-lg font-semibold">{data.lastUploaded?.upload?.at ? ago(data.lastUploaded.upload.at) : 'Nenhuma'}</div>
            <div className="truncate text-xs text-slate-500">{data.lastUploaded?.upload?.remote ?? 'Configure um destino acima'}</div>
          </Card>
        </div>
      )}

      {data?.continuous && <ContinuousCard c={data.continuous} />}

      {data && lastAgeH > 26 && (
        <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {last ? 'O último backup concluído tem mais de um dia.' : 'Ainda não há backup concluído.'} Confira se o serviço de backup está rodando
          (<code>omni ps backup</code> e <code>omni logs backup</code>).
        </p>
      )}
      {last && !last.encrypted && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Os backups estão sem criptografia e sem as chaves. Em &quot;Configurações do backup&quot;, gere o par de chaves ou informe a chave pública para cifrar (e para poder enviar à nuvem).
        </p>
      )}
      {data?.runs.some((r) => r.stalled) && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          O pedido de backup está parado na fila: o serviço de backup não parece estar rodando neste servidor.
        </p>
      )}

      {data && (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">Data</th><th className="px-4 py-3 font-medium">Origem</th>
                <th className="px-4 py-3 font-medium">Situação</th><th className="px-4 py-3 font-medium">Conteúdo</th>
                <th className="px-4 py-3 font-medium">Tamanho</th><th className="px-4 py-3 font-medium">Nuvem</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-slate-500">Nenhum backup registrado ainda.</td></tr>}
              {data.runs.map((r) => (
                <tr key={r.id} className="border-t border-slate-100 align-top">
                  <td className="whitespace-nowrap px-4 py-2">
                    {dateTime(r.finishedAt ?? r.createdAt)}
                    {r.label && <div className="text-xs text-slate-400">{r.label}</div>}
                  </td>
                  <td className="px-4 py-2 text-slate-600">{r.trigger === 'scheduled' ? 'Automático' : 'Manual'}</td>
                  <td className="px-4 py-2">
                    <Badge color={STATUS[r.status].color}>{STATUS[r.status].label}</Badge>
                    {r.status === 'ok' && r.available === false && <div className="mt-1 text-xs text-slate-400">Apagado pela retenção</div>}
                    {r.status === 'ok' && r.encrypted === false && <div className="mt-1 text-xs text-amber-700">Sem criptografia</div>}
                    {r.error && <div className={`mt-1 max-w-xs text-xs ${r.status === 'failed' ? 'text-red-700' : 'text-slate-500'}`}>{r.error}</div>}
                  </td>
                  <td className="px-4 py-2 text-slate-600">{r.components.map((c) => PART[c.name] ?? c.name).join(', ') || '—'}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-slate-600">
                    {r.totalBytes ? size(r.totalBytes) : '—'}
                    {r.media && r.media.allBytes > r.media.newBytes && <div className="text-xs text-slate-400">+ {size(r.media.allBytes - r.media.newBytes)} de anexos já copiados</div>}
                  </td>
                  <td className="px-4 py-2">
                    {r.upload ? (
                      <>
                        <Badge color={UP[r.upload.status].color}>{UP[r.upload.status].label}</Badge>
                        {r.upload.status === 'done' && r.upload.remote && <div className="mt-1 max-w-[14rem] break-all text-xs text-slate-500">{r.upload.remote}</div>}
                        {r.upload.error && r.upload.status !== 'done' && <div className="mt-1 max-w-xs text-xs text-red-700">{r.upload.error}</div>}
                        {(r.upload.status === 'failed' || r.upload.status === 'pending') && r.upload.error && (
                          <button type="button" className="mt-1 text-xs text-blue-700 underline" disabled={busyUp === r.id} onClick={() => resend(r.id)}>Reenviar</button>
                        )}
                      </>
                    ) : <span className="text-slate-400">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <p className="text-xs text-slate-500">
        Cada backup copia só os anexos novos e usa os que já estavam copiados, por isso o tamanho costuma ser pequeno. Mesmo assim, cada um restaura tudo.
        Os arquivos ficam na pasta de backups do servidor. Para testar ou restaurar um backup, use o rótulo mostrado na data
        (ex.: <code>sh deploy/restore.sh --teste 2026-12-15_030000</code>). Para restaurar da nuvem, baixe a pasta do backup (prefixo/rótulo) e a pasta de anexos (prefixo/anexos) para a pasta de backups do servidor e rode o mesmo comando.
      </p>
    </div>
  );
}
