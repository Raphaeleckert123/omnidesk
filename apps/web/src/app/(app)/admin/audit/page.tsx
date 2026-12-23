'use client';

import { useEffect, useState } from 'react';
import { Card, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';

interface Row { id: string; action: string; entity: string | null; entityId: string | null; meta: unknown; ip: string | null; createdAt: string; userName: string | null }

const LABELS: Record<string, string> = {
  'auth.login': 'Login', 'auth.login_failed': 'Falha de login', 'auth.locked': 'Conta bloqueada por tentativas',
  'auth.mfa_failed': 'Código 2FA inválido', 'auth.2fa_enabled': '2FA ativado', 'auth.2fa_disabled': '2FA desativado',
  'auth.password_changed': 'Senha alterada', 'auth.refresh_reuse_detected': 'Reuso de sessão detectado (possível roubo)',
  'tenant.signup': 'Empresa criada', 'user.create': 'Usuário criado', 'user.update': 'Usuário alterado',
  'department.create': 'Setor criado', 'department.update': 'Setor alterado', 'department.delete': 'Setor excluído',
  'channel.create': 'Canal criado', 'channel.update': 'Canal alterado',
  'history.read': 'Histórico do cliente: conversa antiga aberta', 'history.search': 'Histórico do cliente: pesquisa',
  'conversation.accept': 'Atendimento assumido', 'conversation.transfer': 'Atendimento transferido', 'conversation.close': 'Atendimento finalizado',
  'backup.requested': 'Backup pedido pelo painel',
};

export default function AuditPage() {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => { api.get<Row[]>('/audit-logs').then(setRows).catch(() => {}); }, []);

  return (
    <div className="max-w-5xl">
      <PageHeader title="Auditoria" description="Registro das ações sensíveis realizadas na empresa (últimos 200 eventos)." />
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs text-slate-500">
            <tr><th className="px-4 py-3 font-medium">Data</th><th className="px-4 py-3 font-medium">Usuário</th><th className="px-4 py-3 font-medium">Ação</th><th className="px-4 py-3 font-medium">IP</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="whitespace-nowrap px-4 py-2 text-slate-500">{dateTime(r.createdAt)}</td>
                <td className="px-4 py-2">{r.userName ?? '—'}</td>
                <td className="px-4 py-2">{LABELS[r.action] ?? r.action}</td>
                <td className="px-4 py-2 text-slate-500">{r.ip ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
