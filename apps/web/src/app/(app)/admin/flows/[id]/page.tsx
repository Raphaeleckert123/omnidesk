'use client';

import '@xyflow/react/dist/style.css';
import {
  addEdge, Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow,
  type Connection, type Edge, type Node,
} from '@xyflow/react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BlockNode, DepartmentNames } from '@/components/flow/BlockNode';
import { BLOCKS, defaultData, OPERATORS, outputsOf, rid, VALIDATIONS, type BlockType, type FlowGraph } from '@/components/flow/types';
import { Badge, Button, ErrorText, Field, Input, Select, Textarea } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { dateTime } from '@/lib/format';
import type { Department } from '@/lib/types';

interface FlowDoc { id: string; name: string; draft: FlowGraph; published: FlowGraph | null; publishedAt: string | null }

const nodeTypes = Object.fromEntries(Object.keys(BLOCKS).map((k) => [k, BlockNode]));

const toRf = (g: FlowGraph) => ({
  nodes: g.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data, deletable: n.type !== 'start' })) as Node[],
  edges: g.edges.map((e) => ({ id: e.id, source: e.source, sourceHandle: e.sourceHandle, target: e.target })) as Edge[],
});

const fromRf = (nodes: Node[], edges: Edge[]): FlowGraph => ({
  nodes: nodes.map((n) => ({ id: n.id, type: n.type as BlockType, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: n.data })),
  edges: edges.map((e) => ({ id: e.id, source: e.source, sourceHandle: e.sourceHandle ?? 'next', target: e.target })),
});

/** JSON com chaves ordenadas: o Postgres (jsonb) reordena as chaves, então comparar JSON.stringify cru daria falso "alterado". */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val,
  );
}
/** Forma normalizada de um grafo, igual à que o editor produz (ignora campos extras/ordem). */
const normalize = (g: FlowGraph | null | undefined) => (g ? canonical(fromRf(toRf(g).nodes, toRf(g).edges)) : '');

export default function FlowEditorPage() {
  return (
    <ReactFlowProvider>
      <Editor />
    </ReactFlowProvider>
  );
}

function Editor() {
  const { id } = useParams<{ id: string }>();
  const rf = useReactFlow();
  const [doc, setDoc] = useState<FlowDoc | null>(null);
  const [name, setName] = useState('');
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<FlowDoc>(`/flows/${id}`).then((d) => {
      setDoc(d);
      setName(d.name);
      const g = toRf(d.draft);
      setNodes(g.nodes);
      setEdges(g.edges);
      setSavedJson(normalize(d.draft));
    });
    api.get<Department[]>('/departments').then(setDepartments).catch(() => {});
  }, [id, setNodes, setEdges]);

  const graph = useMemo(() => fromRf(nodes, edges), [nodes, edges]);
  const dirty = doc !== null && (canonical(graph) !== savedJson || name !== doc.name);
  const unpublished = doc !== null && normalize(doc.published) !== savedJson;

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Cada saída liga em um único bloco: uma nova ligação substitui a anterior.
  const onConnect = useCallback((c: Connection) => {
    setEdges((eds) => addEdge({ ...c, id: `e-${rid()}` }, eds.filter((e) => !(e.source === c.source && (e.sourceHandle ?? 'next') === (c.sourceHandle ?? 'next')))));
  }, [setEdges]);

  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  const updateData = useCallback((patch: Record<string, any>) => {
    if (!selectedId) return;
    setNodes((ns) => ns.map((n) => (n.id === selectedId ? { ...n, data: { ...n.data, ...patch } } : n)));
    // Remove ligações de saídas que deixaram de existir (opção excluída, modo da condição alterado).
    setEdges((es) => {
      const node = nodes.find((n) => n.id === selectedId);
      if (!node) return es;
      const valid = new Set(outputsOf(node.type as BlockType, { ...node.data, ...patch }).map((o) => o.id));
      return es.filter((e) => e.source !== selectedId || valid.has(e.sourceHandle ?? 'next'));
    });
  }, [selectedId, setNodes, setEdges, nodes]);

  function addBlock(type: BlockType) {
    const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const node: Node = { id: `${type}-${rid()}`, type, position: { x: center.x - 128 + Math.random() * 40, y: center.y - 40 + Math.random() * 40 }, data: defaultData(type) };
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), { ...node, selected: true }]);
    setSelectedId(node.id);
  }

  async function save(): Promise<boolean> {
    setBusy(true);
    setNotice('');
    try {
      const d = await api.patch<FlowDoc>(`/flows/${id}`, { name, draft: graph });
      setDoc(d);
      setSavedJson(normalize(d.draft));
      setNotice('Rascunho salvo.');
      return true;
    } catch (e) {
      setErrors([(e as Error).message]);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    setErrors([]);
    if (dirty && !(await save())) return;
    setBusy(true);
    try {
      const d = await api.post<FlowDoc>(`/flows/${id}/publish`);
      setDoc(d);
      setNotice('Fluxo publicado! Os canais que usam este fluxo já estão com a nova versão.');
    } catch (e) {
      const data = (e as ApiError).data as { errors?: string[] } | undefined;
      setErrors(data?.errors ?? [(e as Error).message]);
      setNotice('');
    } finally {
      setBusy(false);
    }
  }

  const deptNames = useMemo(() => Object.fromEntries(departments.map((d) => [d.id, d.name])), [departments]);

  if (!doc) return <div className="p-8 text-sm text-slate-500">Carregando...</div>;

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2.5">
        <Link href="/admin/flows" className="text-sm text-slate-500 hover:text-slate-700">← Fluxos</Link>
        <Input value={name} onChange={(e) => setName(e.target.value)} className="max-w-xs py-1.5 font-medium" aria-label="Nome do fluxo" />
        <div className="flex gap-1">
          {doc.publishedAt ? <Badge color="green">Publicado {dateTime(doc.publishedAt)}</Badge> : <Badge color="yellow">Nunca publicado</Badge>}
          {(dirty || (doc.publishedAt && unpublished)) && <Badge color="yellow">{dirty ? 'Alterações não salvas' : 'Rascunho diferente do publicado'}</Badge>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {notice && <span className="text-sm text-emerald-700">{notice}</span>}
          <Button variant="secondary" onClick={save} disabled={busy || !dirty}>Salvar rascunho</Button>
          <Button onClick={publish} disabled={busy}>Publicar</Button>
        </div>
      </header>
      {errors.length > 0 && (
        <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
          <b>Não foi possível publicar:</b>
          <ul className="ml-5 list-disc">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <aside className="w-48 shrink-0 space-y-1.5 overflow-y-auto border-r border-slate-200 bg-white p-3">
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Adicionar bloco</div>
          {(Object.keys(BLOCKS) as BlockType[]).filter((t) => t !== 'start').map((t) => (
            <button key={t} onClick={() => addBlock(t)} title={BLOCKS[t].description}
              className="flex w-full items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-2 text-left text-sm hover:bg-slate-50">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: BLOCKS[t].color }} />
              {BLOCKS[t].label}
            </button>
          ))}
          <p className="pt-3 text-xs leading-relaxed text-slate-500">
            Arraste da bolinha à direita de um bloco até outro bloco para ligá-los. Selecione e tecle <kbd>Delete</kbd> para remover.
          </p>
        </aside>

        <div className="min-w-0 flex-1">
          <DepartmentNames.Provider value={deptNames}>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onSelectionChange={({ nodes: sel }) => setSelectedId(sel[0]?.id ?? null)}
              deleteKeyCode={['Delete', 'Backspace']}
              defaultEdgeOptions={{ type: 'smoothstep', style: { strokeWidth: 2 } }}
              fitView
              fitViewOptions={{ padding: 0.15 }}
              minZoom={0.2}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={20} />
              <Controls />
              <MiniMap pannable zoomable />
            </ReactFlow>
          </DepartmentNames.Provider>
        </div>

        <aside className="w-80 shrink-0 overflow-y-auto border-l border-slate-200 bg-white p-4">
          {selected ? (
            <Inspector key={selected.id} type={selected.type as BlockType} data={selected.data} departments={departments} onChange={updateData} />
          ) : (
            <div className="space-y-3 text-sm text-slate-500">
              <p>Selecione um bloco para editar.</p>
              <div className="rounded-lg bg-slate-50 p-3 text-xs leading-relaxed">
                <b className="text-slate-700">Variáveis disponíveis nos textos:</b><br />
                <code>{'{{contact.name}}'}</code> nome do cliente<br />
                <code>{'{{contact.email}}'}</code> e <code>{'{{contact.phone}}'}</code><br />
                <code>{'{{protocol}}'}</code> protocolo do atendimento<br />
                <code>{'{{vars.cpf}}'}</code> respostas das perguntas<br />
                <code>{'{{vars.resposta.campo}}'}</code> dados retornados por uma integração
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function Inspector({ type, data, departments, onChange }: { type: BlockType; data: Record<string, any>; departments: Department[]; onChange(p: Record<string, any>): void }) {
  const meta = BLOCKS[type];
  const text = (label: string, key: string, rows = 3, hint?: string) => (
    <Field label={label} hint={hint}><Textarea rows={rows} value={data[key] ?? ''} onChange={(e) => onChange({ [key]: e.target.value })} /></Field>
  );

  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide" style={{ color: meta.color }}>{meta.label}</div>
        <p className="text-xs text-slate-500">{meta.description}</p>
      </div>
      {type !== 'start' && (
        <Field label="Título (opcional)"><Input value={data.title ?? ''} onChange={(e) => onChange({ title: e.target.value })} /></Field>
      )}

      {type === 'start' && <p className="text-sm text-slate-600">O fluxo começa aqui quando o cliente envia a primeira mensagem. Ligue a saída ao primeiro bloco.</p>}

      {type === 'message' && text('Mensagem', 'text', 5)}

      {type === 'menu' && (
        <>
          {text('Pergunta', 'text', 3)}
          <div className="space-y-2">
            <span className="text-sm font-medium text-slate-700">Opções</span>
            {(data.options as { id: string; label: string }[]).map((o, i) => (
              <div key={o.id} className="flex items-center gap-2">
                <span className="w-5 text-right text-sm text-slate-500">{i + 1}.</span>
                <Input value={o.label} onChange={(e) => onChange({ options: data.options.map((x: any) => (x.id === o.id ? { ...x, label: e.target.value } : x)) })} />
                <button className="text-lg text-slate-400 hover:text-red-600" aria-label="Remover opção"
                  onClick={() => onChange({ options: data.options.filter((x: any) => x.id !== o.id) })}>×</button>
              </div>
            ))}
            {data.options.length < 20 && (
              <Button variant="secondary" className="w-full" onClick={() => onChange({ options: [...data.options, { id: rid(), label: `Opção ${data.options.length + 1}` }] })}>+ Opção</Button>
            )}
          </div>
          {text('Mensagem de opção inválida', 'invalidText', 2)}
          <Field label="Tentativas antes da saída “Após erros”" hint="Se a saída “Após erros” não estiver ligada, o menu é repetido.">
            <Input type="number" min={1} max={10} value={data.maxRetries ?? 3} onChange={(e) => onChange({ maxRetries: Number(e.target.value) })} />
          </Field>
        </>
      )}

      {type === 'question' && (
        <>
          {text('Pergunta', 'text', 3)}
          <Field label="Salvar resposta na variável" hint="Use depois como {{vars.nome_da_variavel}}">
            <Input value={data.variable ?? ''} onChange={(e) => onChange({ variable: e.target.value.replace(/[^a-zA-Z0-9_]/g, '') })} />
          </Field>
          <Field label="Validação">
            <Select value={data.validation ?? 'text'} onChange={(e) => onChange({ validation: e.target.value })}>
              {Object.entries(VALIDATIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field label="Também salvar no cadastro do contato">
            <Select value={data.saveToContact ?? ''} onChange={(e) => onChange({ saveToContact: e.target.value || undefined })}>
              <option value="">Não</option><option value="name">Nome</option><option value="email">E-mail</option><option value="phone">Telefone</option>
            </Select>
          </Field>
          {text('Mensagem de resposta inválida', 'invalidText', 2)}
        </>
      )}

      {type === 'identify' && (
        <>
          {text('Pedido do documento', 'text', 3)}
          {text('Mensagem de documento inválido', 'invalidText', 2)}
          <Field label="Tentativas antes de seguir como não encontrado">
            <Input type="number" min={1} max={10} value={data.maxRetries ?? 3} onChange={(e) => onChange({ maxRetries: Math.max(1, Math.min(10, Number(e.target.value) || 3)) })} />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={data.skipIfKnown !== false} onChange={(e) => onChange({ skipIfKnown: e.target.checked })} />
            Não perguntar se o cliente já foi reconhecido pelo telefone
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={!!data.createIfMissing} onChange={(e) => onChange({ createIfMissing: e.target.checked })} />
            Cadastrar o cliente se o documento não existir (sai por &quot;Não encontrado&quot;)
          </label>
          <p className="text-xs text-slate-500">Encontrado: o atendimento é vinculado ao cadastro e as variáveis {'{{vars.cliente_nome}}'} e {'{{vars.documento}}'} ficam disponíveis.</p>
        </>
      )}

      {type === 'condition' && (
        <>
          <Field label="Verificar">
            <Select value={data.mode ?? 'business_hours'} onChange={(e) => onChange({ mode: e.target.value })}>
              <option value="business_hours">Horário de atendimento</option>
              <option value="variable">Valor de uma variável</option>
            </Select>
          </Field>
          {data.mode === 'business_hours' ? (
            <p className="text-xs text-slate-500">Usa o horário configurado em <Link className="text-brand-600 underline" href="/admin/business-hours">Horário de atendimento</Link>.</p>
          ) : (
            <>
              <Field label="Variável"><Input value={data.variable ?? ''} placeholder="ex.: cpf" onChange={(e) => onChange({ variable: e.target.value.replace(/[^a-zA-Z0-9_]/g, '') })} /></Field>
              <Field label="Condição">
                <Select value={data.operator ?? ''} onChange={(e) => onChange({ operator: e.target.value })}>
                  <option value="">Escolha...</option>
                  {Object.entries(OPERATORS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </Field>
              {!['exists', 'not_exists'].includes(data.operator) && (
                <Field label="Valor"><Input value={data.value ?? ''} onChange={(e) => onChange({ value: e.target.value })} /></Field>
              )}
            </>
          )}
        </>
      )}

      {type === 'http' && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Método">
              <Select value={data.method} onChange={(e) => onChange({ method: e.target.value })}>
                {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m}>{m}</option>)}
              </Select>
            </Field>
            <div className="col-span-2"><Field label="Salvar resposta em"><Input value={data.saveAs ?? ''} onChange={(e) => onChange({ saveAs: e.target.value.replace(/[^a-zA-Z0-9_]/g, '') })} /></Field></div>
          </div>
          <Field label="URL" hint="Pode usar variáveis, ex.: https://erp.exemplo.com/boletos?cpf={{vars.cpf}}">
            <Textarea rows={2} value={data.url ?? ''} onChange={(e) => onChange({ url: e.target.value })} />
          </Field>
          <div className="space-y-2">
            <span className="text-sm font-medium text-slate-700">Cabeçalhos</span>
            {((data.headers ?? []) as { key: string; value: string }[]).map((h, i) => (
              <div key={i} className="flex gap-1">
                <Input placeholder="Nome" value={h.key} onChange={(e) => onChange({ headers: data.headers.map((x: any, j: number) => (j === i ? { ...x, key: e.target.value } : x)) })} />
                <Input placeholder="Valor" value={h.value} onChange={(e) => onChange({ headers: data.headers.map((x: any, j: number) => (j === i ? { ...x, value: e.target.value } : x)) })} />
                <button className="px-1 text-lg text-slate-400 hover:text-red-600" onClick={() => onChange({ headers: data.headers.filter((_: any, j: number) => j !== i) })}>×</button>
              </div>
            ))}
            <Button variant="secondary" className="w-full" onClick={() => onChange({ headers: [...(data.headers ?? []), { key: '', value: '' }] })}>+ Cabeçalho</Button>
          </div>
          {data.method !== 'GET' && text('Corpo (JSON)', 'body', 4, 'Ex.: {"cpf": "{{vars.cpf}}"}')}
          <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">
            Por segurança, endereços de rede interna são bloqueados. Se a resposta não for 2xx ou a chamada falhar, o fluxo segue pela saída “Erro”.
          </p>
        </>
      )}

      {type === 'ai' && (
        <>
          {text('Mensagem de abertura (opcional)', 'text', 2, 'Enviada ao entrar no bloco. Se o cliente já fez uma pergunta, a IA responde em seguida.')}
          {text('Instruções para esta etapa (opcional)', 'instructions', 4, 'Ex.: “Ajude apenas com dúvidas sobre pedidos e entregas.” Somam-se às instruções gerais da IA.')}
          <Field label="Máximo de respostas da IA" hint="Ao atingir o limite, o cliente segue pela saída “Chamar atendente”.">
            <Input type="number" min={1} max={20} value={data.maxTurns ?? 6} onChange={(e) => onChange({ maxTurns: Number(e.target.value) })} />
          </Field>
          {text('Mensagem ao atingir o limite (opcional)', 'limitText', 2)}
          <p className="rounded-lg bg-fuchsia-50 p-2 text-xs text-fuchsia-900">
            A IA responde só com o que está na <Link className="underline" href="/admin/knowledge">base de conhecimento</Link>. Quando não sabe, o cliente pede uma pessoa ou há erro,
            segue por “Chamar atendente” (ligue a um bloco Transferir). “Resolvido” sem ligação encerra o atendimento.
            Configure o provedor em <Link className="underline" href="/admin/ai">Inteligência artificial</Link>.
          </p>
        </>
      )}

      {type === 'transfer' && (
        <>
          <Field label="Setor de destino">
            <Select value={data.departmentId ?? ''} onChange={(e) => onChange({ departmentId: e.target.value })}>
              <option value="">Escolha...</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </Select>
          </Field>
          {text('Mensagem ao transferir (opcional)', 'text', 3)}
        </>
      )}

      {type === 'end' && text('Mensagem de encerramento (opcional)', 'text', 3)}

      <ErrorText>{null}</ErrorText>
    </div>
  );
}
