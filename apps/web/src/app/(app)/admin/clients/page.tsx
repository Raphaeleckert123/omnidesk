'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';

interface Usage {
  users: number; activeUsers: number; channels: number; conversations: number;
  messagesIn: number; messagesOut: number; mediaBytes: number; aiTokensMonth: number; lastMessageAt: string | null;
}
interface Client {
  id: string; name: string; slug: string; createdAt: string; owner: boolean;
  suspended: boolean; suspendedAt: string | null; suspendReason: string | null; usage: Usage;
}
interface Created { tenant: { id: string; name: string }; admin: { name: string; email: string; temporaryPassword: string } }

const num = (n: number) => n.toLocaleString('pt-BR');
function size(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1).replace('.', ',')} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

export default function ClientsPage() {
  const [days, setDays] = useState(30);
  const [clients, setClients] = useState<Client[] | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<{ companyName: string; adminName: string; adminEmail: string } | null>(null);
  const [formError, setFormError] = useState('');
  const [created, setCreated] = useState<Created | null>(null);
  const [suspending, setSuspending] = useState<{ client: Client; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.get<{ tenants: Client[] }>(`/platform/tenants?days=${days}`)
      .then((r) => { setClients(r.tenants); setError(''); })
      .catch((e) => setError((e as Error).message));
  }, [days]);
  useEffect(load, [load]);

  async function create() {
    if (!form) return;
    setBusy(true); setFormError('');
    try {
      setCreated(await api.post<Created>('/platform/tenants', form));
      setForm(null);
      load();
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function suspend() {
    if (!suspending) return;
    setBusy(true);
    try {
      await api.post(`/platform/tenants/${suspending.client.id}/suspend`, { reason: suspending.reason.trim() || undefined });
      setSuspending(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function reactivate(c: Client) {
    if (!confirm(`Reativar ${c.name}? A equipe volta a entrar e os canais voltam a atender.`)) return;
    try {
      await api.post(`/platform/tenants/${c.id}/reactivate`);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const shown = (clients ?? []).filter((c) => c.name.toLowerCase().includes(search.trim().toLowerCase()));
  const active = (clients ?? []).filter((c) => !c.suspended).length;

  return (
    <div className="max-w-7xl">
      <PageHeader title="Empresas clientes"
        description="Crie empresas, acompanhe o uso de cada uma e suspenda o acesso quando precisar."
        actions={<Button onClick={() => { setFormError(''); setForm({ companyName: '', adminName: '', adminEmail: '' }); }}>Nova empresa</Button>} />
      <ErrorText>{error}</ErrorText>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Input className="max-w-xs" placeholder="Buscar empresa" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Select className="w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>Últimos 7 dias</option><option value={30}>Últimos 30 dias</option><option value={90}>Últimos 90 dias</option>
        </Select>
        {clients && <span className="text-sm text-slate-500">{active} ativa(s) de {clients.length}</span>}
      </div>

      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs text-slate-500">
            <tr>
              <th className="px-4 py-3 font-medium">Empresa</th>
              <th className="px-4 py-3 font-medium">Usuários</th>
              <th className="px-4 py-3 font-medium">Canais</th>
              <th className="px-4 py-3 font-medium">Conversas</th>
              <th className="px-4 py-3 font-medium">Mensagens (recebidas / enviadas)</th>
              <th className="px-4 py-3 font-medium">Arquivos</th>
              <th className="px-4 py-3 font-medium">IA no mês</th>
              <th className="px-4 py-3 font-medium">Última mensagem</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody>
            {clients === null && !error && <tr><td colSpan={9} className="px-4 py-6 text-center text-slate-400">Carregando...</td></tr>}
            {shown.map((c) => (
              <tr key={c.id} className="border-t border-slate-100 align-top">
                <td className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{c.name}</span>
                    {c.owner && <Badge color="purple">Sua empresa</Badge>}
                    {c.suspended ? <Badge color="red">Suspensa</Badge> : <Badge color="green">Ativa</Badge>}
                  </div>
                  <div className="text-xs text-slate-500">Desde {dateTime(c.createdAt)}</div>
                  {c.suspended && (
                    <div className="mt-1 text-xs text-red-700">
                      Suspensa em {c.suspendedAt ? dateTime(c.suspendedAt) : '—'}{c.suspendReason ? `: ${c.suspendReason}` : ''}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 tabular-nums">{c.usage.activeUsers}{c.usage.users !== c.usage.activeUsers && <span className="text-slate-400"> / {c.usage.users}</span>}</td>
                <td className="px-4 py-3 tabular-nums">{c.usage.channels}</td>
                <td className="px-4 py-3 tabular-nums">{num(c.usage.conversations)}</td>
                <td className="px-4 py-3 tabular-nums">{num(c.usage.messagesIn)} / {num(c.usage.messagesOut)}</td>
                <td className="px-4 py-3 tabular-nums">{size(c.usage.mediaBytes)}</td>
                <td className="px-4 py-3 tabular-nums">{c.usage.aiTokensMonth ? `${num(c.usage.aiTokensMonth)} tokens` : '—'}</td>
                <td className="px-4 py-3 text-slate-500">{c.usage.lastMessageAt ? dateTime(c.usage.lastMessageAt) : 'Nunca'}</td>
                <td className="px-4 py-3 text-right">
                  {!c.owner && (c.suspended
                    ? <Button variant="secondary" onClick={() => reactivate(c)}>Reativar</Button>
                    : <Button variant="ghost" className="text-red-700" onClick={() => setSuspending({ client: c, reason: '' })}>Suspender</Button>)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <p className="mt-3 text-xs text-slate-500">
        Conversas e mensagens contam o período escolhido. Usuários, canais e arquivos mostram o total de hoje; a IA, o consumo do mês.
      </p>

      {form && (
        <Modal open title="Nova empresa cliente" onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={create} disabled={busy}>{busy ? 'Criando...' : 'Criar empresa'}</Button></>}>
          <Field label="Nome da empresa"><Input value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} /></Field>
          <Field label="Nome do administrador"><Input value={form.adminName} onChange={(e) => setForm({ ...form, adminName: e.target.value })} /></Field>
          <Field label="E-mail do administrador" hint="É o login dele. A senha provisória aparece na próxima tela.">
            <Input type="email" value={form.adminEmail} onChange={(e) => setForm({ ...form, adminEmail: e.target.value })} />
          </Field>
          <ErrorText>{formError}</ErrorText>
        </Modal>
      )}

      {created && (
        <Modal open title="Empresa criada" onClose={() => setCreated(null)} footer={<Button onClick={() => setCreated(null)}>Pronto, anotei</Button>}>
          <p className="text-sm">
            <strong>{created.tenant.name}</strong> já pode entrar no painel. Passe ao administrador o login abaixo por um canal seguro;
            a senha provisória <strong>não aparece de novo</strong>.
          </p>
          <div className="space-y-1 rounded-lg bg-slate-50 p-3 font-mono text-sm">
            <div>Login: {created.admin.email}</div>
            <div className="flex items-center justify-between gap-2">
              <span>Senha: {created.admin.temporaryPassword}</span>
              <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => navigator.clipboard?.writeText(created.admin.temporaryPassword)}>Copiar</Button>
            </div>
          </div>
          <p className="text-xs text-slate-500">Peça para ele trocar a senha e ativar a verificação em duas etapas em Minha conta no primeiro acesso.</p>
        </Modal>
      )}

      {suspending && (
        <Modal open title={`Suspender ${suspending.client.name}?`} onClose={() => setSuspending(null)}
          footer={<><Button variant="secondary" onClick={() => setSuspending(null)}>Cancelar</Button>
            <Button className="bg-red-600 hover:bg-red-700" onClick={suspend} disabled={busy}>{busy ? 'Suspendendo...' : 'Suspender'}</Button></>}>
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
            <li>Toda a equipe sai do painel na hora e não consegue entrar.</li>
            <li>O chat do site some e as mensagens novas do WhatsApp não entram no sistema enquanto durar a suspensão.</li>
            <li>Nada é apagado: ao reativar, tudo volta como estava.</li>
          </ul>
          <Field label="Motivo (opcional, aparece só para você)">
            <Textarea rows={2} maxLength={300} value={suspending.reason} onChange={(e) => setSuspending({ ...suspending, reason: e.target.value })} />
          </Field>
        </Modal>
      )}
    </div>
  );
}
