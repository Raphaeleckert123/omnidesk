'use client';

import { useState } from 'react';
import { Button, ErrorText, Field, Input, Modal } from '@/components/ui';
import { api } from '@/lib/api';

export interface PrivacySubject { customerId?: string; contactId?: string }

const query = (s: PrivacySubject) => (s.customerId ? `customerId=${s.customerId}` : `contactId=${s.contactId}`);

/** Direitos do titular (LGPD): baixar o relatório com os dados dele e anonimizar. Só administradores. */
export function PrivacyActions({ subject, name, onDone }: { subject: PrivacySubject; name: string; onDone?(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [anonOpen, setAnonOpen] = useState(false);

  async function download() {
    setBusy(true);
    setError('');
    try {
      const data = await api.get<unknown>(`/privacy/export?${query(subject)}`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `dados-${name.normalize('NFD').replace(/[^\w]+/g, '-').toLowerCase().replace(/^-|-$/g, '') || 'titular'}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">🔒 LGPD — direitos do titular</h3>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" className="px-2 py-1 text-xs" disabled={busy} onClick={download}
          title="Arquivo com cadastro, contatos, conversas, anexos, ligações e campanhas desta pessoa">{busy ? 'Gerando...' : '⬇️ Baixar dados'}</Button>
        <button className="px-2 py-1 text-xs font-medium text-red-600 hover:underline" onClick={() => setAnonOpen(true)}>Anonimizar...</button>
      </div>
      <ErrorText>{error}</ErrorText>
      {anonOpen && <AnonymizeModal subject={subject} name={name} onClose={() => setAnonOpen(false)} onDone={() => { setAnonOpen(false); onDone?.(); }} />}
    </div>
  );
}

function AnonymizeModal({ subject, name, onClose, onDone }: { subject: PrivacySubject; name: string; onClose(): void; onDone(): void }) {
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ conversations: number; files: number; contacts: number } | null>(null);

  async function run() {
    setBusy(true);
    setError('');
    try {
      setResult(await api.post(`/privacy/anonymize`, { ...subject, confirm }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <Modal open title="Titular anonimizado" onClose={onDone} footer={<Button onClick={onDone}>Fechar</Button>}>
        <p className="text-sm text-slate-700">
          Pronto: {result.conversations} atendimento(s) e {result.files} arquivo(s) apagados, {result.contacts} contato(s) anonimizado(s).
          Os relatórios continuam com os números (protocolos, datas, tempos e notas), sem ligação com a pessoa.
        </p>
      </Modal>
    );
  }
  return (
    <Modal open title={`Anonimizar ${name}?`} onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button className="bg-red-600 hover:bg-red-700" disabled={busy || confirm !== 'ANONIMIZAR'} onClick={run}>{busy ? 'Anonimizando...' : 'Anonimizar definitivamente'}</Button></>}>
      <div className="space-y-2 text-sm text-slate-700">
        <p>Para atender ao pedido de eliminação do titular (LGPD, art. 18). <strong>Não pode ser desfeito.</strong></p>
        <ul className="list-disc space-y-0.5 pl-5">
          <li>Apaga mensagens, anexos, gravações, transcrições e análises da IA de todos os atendimentos desta pessoa (atendimentos em aberto são finalizados).</li>
          <li>Troca nome, telefone, e-mail e identificadores dos contatos; exclui o cadastro de cliente (documento e etiquetas).</li>
          <li>Tira o número das ligações e dos envios de campanha.</li>
          <li>Ficam só os números para relatórios (protocolo, datas, tempos e notas).</li>
        </ul>
        <p className="text-xs text-slate-500">Dica: baixe os dados antes, se a pessoa também pediu uma cópia. Backups antigos somem conforme a rotação dos backups.</p>
        <Field label="Digite ANONIMIZAR para confirmar">
          <Input value={confirm} onChange={(e) => setConfirm(e.target.value.toUpperCase())} autoComplete="off" />
        </Field>
        <ErrorText>{error}</ErrorText>
      </div>
    </Modal>
  );
}
