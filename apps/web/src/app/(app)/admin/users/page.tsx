'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, ErrorText, Field, Input, Modal, PageHeader, Select } from '@/components/ui';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { ROLE_LABEL, type Department, type Role, type PermissionInfo, type UserRow } from '@/lib/types';

interface FormState { permissions: string[]; id?: string; name: string; email: string; password: string; role: Role; maxConcurrent: number; departmentIds: string[]; active: boolean; remoteAccess: boolean; totpEnabled: boolean }
const EMPTY: FormState = { permissions: [], name: '', email: '', password: '', role: 'agent', maxConcurrent: 5, departmentIds: [], active: true, remoteAccess: false, totpEnabled: false };

export default function UsersPage() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [error, setError] = useState('');
  const [catalog, setCatalog] = useState<PermissionInfo[]>([]);
  // A opção de acesso remoto só aparece se o servidor tiver a VPN configurada (PANEL_REMOTE_NETWORKS).
  const [remoteEnabled, setRemoteEnabled] = useState(false);
  useEffect(() => { api.get<{ enabled: boolean }>('/users/remote-access').then((r) => setRemoteEnabled(r.enabled)).catch(() => {}); }, []);
  const defaultsOf = (role: Role) => catalog.filter((p) => p.roles.includes(role)).map((p) => p.key);

  const load = useCallback(() => {
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<PermissionInfo[]>('/users/permissions').then(setCatalog).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const deptName = (id: string) => departments.find((d) => d.id === id)?.name ?? '?';

  async function reset2fa() {
    if (!form?.id || !confirm(`Desligar o 2FA de ${form.name}? A pessoa sai de todos os aparelhos e precisa ativar de novo em Minha conta, na rede da empresa.`)) return;
    setError('');
    try {
      await api.post(`/users/${form.id}/reset-2fa`);
      setForm({ ...form, totpEnabled: false });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function save() {
    if (!form) return;
    setError('');
    try {
      if (form.id) {
        await api.patch(`/users/${form.id}`, {
          name: form.name, role: form.role, maxConcurrent: form.maxConcurrent, departmentIds: form.departmentIds, active: form.active,
          ...(remoteEnabled ? { remoteAccess: form.remoteAccess } : {}),
          ...(form.role !== 'admin' && catalog.length ? { permissions: form.permissions } : {}),
          ...(form.password ? { password: form.password } : {}),
        });
      } else {
        await api.post('/users', {
          name: form.name, email: form.email, password: form.password, role: form.role, maxConcurrent: form.maxConcurrent, departmentIds: form.departmentIds,
          ...(remoteEnabled ? { remoteAccess: form.remoteAccess } : {}),
          ...(form.role !== 'admin' && catalog.length ? { permissions: form.permissions } : {}),
        });
      }
      setForm(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="max-w-6xl">
      <PageHeader title="Usuários" description="Atendentes, supervisores e administradores da empresa."
        actions={<Button onClick={() => { setError(''); setForm({ ...EMPTY }); }}>Novo usuário</Button>} />
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs text-slate-500">
            <tr>
              <th className="px-4 py-3 font-medium">Nome</th><th className="px-4 py-3 font-medium">Perfil</th><th className="px-4 py-3 font-medium">Setores</th>
              <th className="px-4 py-3 font-medium">Limite</th><th className="px-4 py-3 font-medium">Situação</th><th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-t border-slate-100">
                <td className="px-4 py-3">
                  <div className="font-medium">{u.name}</div>
                  <div className="text-xs text-slate-500">{u.email}</div>
                </td>
                <td className="px-4 py-3">{u.role && ROLE_LABEL[u.role]}</td>
                <td className="px-4 py-3"><div className="flex flex-wrap gap-1">{u.departmentIds.map((d) => <Badge key={d}>{deptName(d)}</Badge>)}</div></td>
                <td className="px-4 py-3 tabular-nums">{u.maxConcurrent}</td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap gap-1">
                    {!u.active ? <Badge color="red">Desativado</Badge> : u.online ? <Badge color="green">Online</Badge> : <Badge>Offline</Badge>}
                    {u.totpEnabled && <Badge color="blue">2FA</Badge>}
                    {remoteEnabled && u.remoteAccess && <Badge color={u.totpEnabled ? 'green' : 'yellow'}>{u.totpEnabled ? 'Acesso remoto' : 'Remoto sem 2FA'}</Badge>}
                  </div>
                </td>
                <td className="px-4 py-3 text-right">
                  <Button variant="ghost" onClick={() => {
                    setError('');
                    setForm({ permissions: u.permissions ?? [], id: u.id, name: u.name, email: u.email ?? '', password: '', role: u.role ?? 'agent', maxConcurrent: u.maxConcurrent ?? 5, departmentIds: u.departmentIds, active: u.active ?? true, remoteAccess: u.remoteAccess ?? false, totpEnabled: u.totpEnabled ?? false });
                  }}>Editar</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {form && (
        <Modal open title={form.id ? 'Editar usuário' : 'Novo usuário'} onClose={() => setForm(null)}
          footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancelar</Button><Button onClick={save}>Salvar</Button></>}>
          <Field label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="E-mail"><Input type="email" value={form.email} disabled={!!form.id} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          <Field label={form.id ? 'Nova senha (opcional)' : 'Senha'} hint="Mínimo de 10 caracteres, com maiúscula, minúscula e número.">
            <Input type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Perfil">
              <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role, permissions: defaultsOf(e.target.value as Role) })} disabled={form.id === me?.id}>
                <option value="agent">Atendente</option><option value="supervisor">Supervisor</option><option value="admin">Administrador</option>
              </Select>
            </Field>
            <Field label="Atendimentos simultâneos">
              <Input type="number" min={1} max={50} value={form.maxConcurrent} onChange={(e) => setForm({ ...form, maxConcurrent: Number(e.target.value) })} />
            </Field>
          </div>
          <Field label="Setores">
            <div className="flex flex-wrap gap-3 rounded-lg border border-slate-200 p-3">
              {departments.map((d) => (
                <label key={d.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={form.departmentIds.includes(d.id)}
                    onChange={(e) => setForm({ ...form, departmentIds: e.target.checked ? [...form.departmentIds, d.id] : form.departmentIds.filter((x) => x !== d.id) })} />
                  {d.name}
                </label>
              ))}
            </div>
          </Field>
          {catalog.length > 0 && (
            <Field label="Permissões" hint={form.role === 'admin' ? 'O administrador sempre tem todas.' : 'Começa pelo padrão do perfil; marque ou desmarque para este usuário.'}>
              <div className="grid gap-1 sm:grid-cols-2">
                {catalog.map((p) => (
                  <label key={p.key} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" disabled={form.role === 'admin'} checked={form.role === 'admin' || form.permissions.includes(p.key)}
                      onChange={(e) => setForm({ ...form, permissions: e.target.checked ? [...form.permissions, p.key] : form.permissions.filter((x) => x !== p.key) })} />
                    {p.label}{!p.roles.includes(form.role) && form.permissions.includes(p.key) && <span className="text-xs text-amber-700">(extra)</span>}
                  </label>
                ))}
              </div>
            </Field>
          )}
          {form.id && form.id !== me?.id && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
              Usuário ativo (desmarque para bloquear o acesso imediatamente)
            </label>
          )}
          {remoteEnabled && (
            <div className="rounded-lg border border-slate-200 p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={form.remoteAccess} onChange={(e) => setForm({ ...form, remoteAccess: e.target.checked })} />
                Acesso remoto (VPN)
              </label>
              <p className="mt-1 text-xs text-slate-500">
                Permite entrar fora da empresa, pelo celular ou de casa, conectado à VPN. Só vale com a verificação em duas etapas (2FA) ativa,
                que a pessoa ativa em Minha conta estando na rede da empresa.
                {form.id && (form.totpEnabled ? ' O 2FA desta conta está ativo.' : ' Esta conta ainda não ativou o 2FA.')}
              </p>
            </div>
          )}
          {form.id && form.id !== me?.id && form.totpEnabled && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 p-3 text-sm">
              <span className="text-slate-600">Verificação em duas etapas ativa. Perdeu o celular?</span>
              <Button variant="secondary" className="shrink-0" onClick={reset2fa}>Desligar 2FA</Button>
            </div>
          )}
          <ErrorText>{error}</ErrorText>
        </Modal>
      )}
    </div>
  );
}
