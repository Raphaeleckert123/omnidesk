'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, PageHeader } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { dateTime, timeAgo } from '@/lib/format';

type Status = 'requested' | 'running' | 'ok' | 'failed';
interface Run {
  id: string; status: Status; trigger: 'scheduled' | 'manual'; label: string | null;
  encrypted: boolean | null; keysIncluded: boolean | null; appVersion: string | null;
  components: { name: string; bytes: number }[]; totalBytes: number; error: string | null;
  createdAt: string; startedAt: string | null; finishedAt: string | null; available: boolean | null; stalled: boolean;
}
interface Data { runs: Run[]; lastOk: Run | null }

const STATUS: Record<Status, { label: string; color: 'gray' | 'blue' | 'green' | 'red' }> = {
  requested: { label: 'Na fila', color: 'gray' }, running: { label: 'Fazendo', color: 'blue' },
  ok: { label: 'Concluído', color: 'green' }, failed: { label: 'Falhou', color: 'red' },
};
const PART: Record<string, string> = { database: 'Conversas e dados', media: 'Anexos', keys: 'Chaves', logs: 'Logs', app: 'Aplicação' };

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

export default function BackupsPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.get<Data>('/backups').then((d) => { setData(d); setError(''); }).catch((e) => {
    setError(e instanceof ApiError && e.status === 403 ? 'Os backups do servidor são gerenciados pelo administrador da plataforma.' : 'Não consegui carregar os backups.');
  }), []);

  useEffect(() => { load(); }, [load]);
  const pending = data?.runs.some((r) => r.status === 'requested' || r.status === 'running');
  // Enquanto há backup na fila ou rodando, atualiza a cada 5 segundos.
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(load, 5000);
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
        description="Cópia completa do servidor: conversas e dados de todas as empresas, anexos, chaves, logs e a aplicação. Roda todo dia sozinho; aqui você acompanha e pode fazer um agora."
        actions={data && <Button onClick={backupNow} disabled={busy || !!pending}>{pending ? 'Backup em andamento...' : 'Fazer backup agora'}</Button>}
      />
      <ErrorText>{error}</ErrorText>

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
            <div className="text-xs text-slate-500">Versão da aplicação</div>
            <div className="mt-1 truncate text-lg font-semibold">{last?.appVersion ?? '—'}</div>
          </Card>
        </div>
      )}

      {data && lastAgeH > 26 && (
        <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {last ? 'O último backup concluído tem mais de um dia.' : 'Ainda não há backup concluído.'} Confira se o serviço de backup está rodando
          (<code>omni ps backup</code> e <code>omni logs backup</code>).
        </p>
      )}
      {last && !last.encrypted && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Os backups estão sem criptografia e sem as chaves. Defina <code>BACKUP_AGE_RECIPIENT</code> no .env do servidor (veja o guia de produção).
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
                <th className="px-4 py-3 font-medium">Tamanho</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-500">Nenhum backup registrado ainda.</td></tr>}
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
                  <td className="whitespace-nowrap px-4 py-2 text-slate-600">{r.totalBytes ? size(r.totalBytes) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <p className="text-xs text-slate-500">
        Os arquivos ficam na pasta de backups do servidor. Para testar ou restaurar um backup, use o rótulo mostrado na data
        (ex.: <code>sh deploy/restore.sh --teste 2026-12-15_030000</code>). Copie a pasta para fora do servidor com frequência.
      </p>
    </div>
  );
}
