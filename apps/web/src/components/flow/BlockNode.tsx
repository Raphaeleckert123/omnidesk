'use client';

import { Handle, Position, type NodeProps } from '@xyflow/react';
import { createContext, memo, useContext } from 'react';

/** Nomes dos setores, para exibir nos blocos de transferência. */
export const DepartmentNames = createContext<Record<string, string>>({});
import { BLOCKS, OPERATORS, outputsOf, VALIDATIONS, type BlockType } from './types';

function summary(type: BlockType, d: Record<string, any>, deptName: (id: string) => string): string {
  switch (type) {
    case 'start': return 'Primeira mensagem do cliente';
    case 'message': case 'menu': return d.text ?? '';
    case 'question': return `${d.text ?? ''}\n→ {{vars.${d.variable ?? '?'}}} · ${VALIDATIONS[d.validation ?? 'text']}`;
    case 'identify': return `${d.text ?? ''}\n→ {{vars.cliente_nome}}${d.skipIfKnown !== false ? ' · pula se já reconhecido' : ''}${d.createIfMissing ? ' · cadastra se novo' : ''}`;
    case 'condition': return d.mode === 'business_hours' ? 'Está no horário de atendimento?' : `{{vars.${d.variable ?? '?'}}} ${OPERATORS[d.operator] ?? '?'} ${d.value ?? ''}`;
    case 'http': return `${d.method} ${d.url}\n→ {{vars.${d.saveAs ?? '?'}}}`;
    case 'ai': return `${d.text ? d.text + '\n' : ''}Até ${d.maxTurns ?? 6} respostas · usa a base de conhecimento`;
    case 'transfer': return `Setor: ${deptName(d.departmentId) || '(escolha)'}`;
    case 'end': return d.text ?? '';
  }
}

function BlockNodeImpl({ type, data, selected }: NodeProps) {
  const t = type as BlockType;
  const meta = BLOCKS[t];
  const outputs = outputsOf(t, data);
  const names = useContext(DepartmentNames);
  const deptName = (id: string) => names[id] ?? '';
  return (
    <div className={`w-64 rounded-xl border bg-white text-left shadow-sm ${selected ? 'ring-2 ring-brand-500' : ''}`} style={{ borderColor: meta.color }}>
      {t !== 'start' && <Handle type="target" position={Position.Left} className="!h-3 !w-3 !border-2 !border-white" style={{ background: meta.color }} />}
      <div className="flex items-center gap-2 rounded-t-xl px-3 py-1.5 text-xs font-semibold text-on-brand" style={{ background: meta.color }}>
        <span>{meta.label}</span>
        {data.title ? <span className="truncate font-normal opacity-80">· {String(data.title)}</span> : null}
      </div>
      <div className="line-clamp-4 whitespace-pre-wrap px-3 py-2 text-xs text-slate-600">{summary(t, data, deptName)}</div>
      {outputs.length > 0 && (
        <div className="border-t border-slate-100 py-1">
          {outputs.map((o) => (
            <div key={o.id} className="relative flex h-6 items-center justify-end pr-4 text-[11px] text-slate-500">
              <span className="truncate pl-3">{o.label}</span>
              <Handle id={o.id} type="source" position={Position.Right} className="!h-3 !w-3 !border-2 !border-white" style={{ background: meta.color, top: '50%' }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const BlockNode = memo(BlockNodeImpl);
