'use client';

/**
 * Janela de transferência do atendimento para outro setor ou atendente, com observação.
 */
import { useEffect, useState } from 'react';
import { Button, ErrorText, Field, Modal, Select, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { type ConversationView, type Department, type UserRow } from '@/lib/types';

export function TransferModal({ conv, onClose, onDone }: { conv: ConversationView; onClose(): void; onDone(): void }) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [departmentId, setDepartmentId] = useState(conv.department?.id ?? '');
  const [userId, setUserId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
    api.get<UserRow[]>('/users').then(setUsers).catch(() => {});
  }, []);

  const eligible = users.filter((u) => (u.active ?? true) && (!departmentId || u.departmentIds.includes(departmentId)) && u.id !== conv.assignedUser?.id);

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await api.post(`/conversations/${conv.id}/transfer`, {
        ...(departmentId ? { departmentId } : {}), ...(userId ? { userId } : {}), ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title="Transferir atendimento" onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button onClick={submit} disabled={busy || (!departmentId && !userId)}>Transferir</Button></>}>
      <Field label="Setor">
        <Select value={departmentId} onChange={(e) => { setDepartmentId(e.target.value); setUserId(''); }}>
          <option value="">Manter setor atual</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </Select>
      </Field>
      <Field label="Atendente" hint="Deixe em branco para enviar à fila do setor (distribuição automática).">
        <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Fila do setor</option>
          {eligible.map((u) => (
            <option key={u.id} value={u.id}>{u.name} {u.online ? (u.agentStatus === 'available' ? '· disponível' : '· em pausa') : '· offline'}</option>
          ))}
        </Select>
      </Field>
      <Field label="Observação para a equipe (opcional)">
        <Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <ErrorText>{error}</ErrorText>
    </Modal>
  );
}
