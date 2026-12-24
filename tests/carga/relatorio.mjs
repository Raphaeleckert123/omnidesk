// Relatório do teste de carga em gráficos: node relatorio.mjs PASTA  (lê o que o carga.sh gravou e escreve PASTA/relatorio.html)
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { carregar, COR, deitadas, ESTILO, n0, n1, NOMES, tempo, tracos } from './graficos.mjs';

const dir = process.argv[2] ?? '/saida', nucleos = cpus().length;
const d = carregar(dir), passos = d.passos.filter((p) => p.inicio);
if (!passos.length) { console.log('Sem resultados para o relatório.'); process.exit(0); }
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const media = (v, k) => (v.length ? v.reduce((a, x) => a + x[k], 0) / v.length : 0);
const nome = (p) => `${p.atendentes} atendentes${p.motores > 1 ? ` · ${p.motores} motores` : ''}${p.backup !== 'não' ? ' + backup' : ''}`;
const pior = Math.max(...passos.map((p) => p.tempos['resposta do atendente']?.p95 ?? 0));
const cats = passos.map(nome), t = (p, k) => p.tempos[k]?.p95 ?? null;
for (const p of passos) {
  const dentro = (x) => x.t * 1000 >= p.inicio && x.t * 1000 <= p.fim;
  p.maq = d.maquina.filter(dentro); p.u = d.uso.filter(dentro);
  p.de = (n) => p.u.filter((x) => x.nome === n);
}
const partes = ['api', 'postgres', 'redis', 'backup', 'carga'], series = (k) => partes.map((n) => ({ nome: NOMES[n], cor: COR[n], v: passos.map((p) => media(p.de(n), k)) })).filter((s) => s.v.some((v) => v > 0.005));
const t0 = passos[0].inicio / 1000, t1 = passos.at(-1).fim / 1000, tempoTodo = d.maquina.filter((x) => x.t >= t0 && x.t <= t1);
const bloco = (titulo, texto, grafico) => `<section><h2>${titulo}</h2><p>${texto}</p>${grafico}</section>`;
const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Teste de carga do OmniDesk</title>
<style>${ESTILO}
body{font:15px/1.5 system-ui,sans-serif;color:var(--tinta);background:var(--fundo);max-width:820px;margin:32px auto;padding:0 16px}h1{font-size:24px}h2{font-size:17px;margin:32px 0 0}p{color:var(--tinta2);margin:2px 0 8px}
table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:6px 8px;border-bottom:1px solid var(--grade)}th:first-child,td:first-child{text-align:left}</style>
<h1>Teste de carga do OmniDesk</h1><p>Medido em ${new Date(passos[0].inicio).toISOString().slice(0, 10)} neste servidor, com ${nucleos} núcleos${process.env.VERSAO ? `, na versão ${esc(process.env.VERSAO)}` : ''}. O simulador roda na mesma máquina e também gasta processador.</p>
${bloco('Tempo que o atendente espera', 'Em 95% das vezes foi mais rápido do que isto (p95). Até 200 ms ninguém percebe; a seta ▶ marca quem passou de 1 segundo.', deitadas({ cats, series: [{ nome: 'Enviar resposta', cor: 'var(--s1)', v: passos.map((p) => t(p, 'resposta do atendente')) }, { nome: 'Mensagem do cliente chegar à tela', cor: 'var(--s2)', v: passos.map((p) => t(p, 'entrega na tela do atendente')) }], fmt: tempo, teto: pior > 1000 ? 1000 : undefined }))}
${bloco('Processador por componente', `Em núcleos ocupados. A máquina tem ${nucleos}.`, deitadas({ cats, series: series('cpu'), empilha: true, limite: { v: nucleos, nome: `limite da máquina: ${nucleos} núcleos` } }))}
${bloco('Memória por componente', 'Em MB.', deitadas({ cats, series: series('mem'), empilha: true, fmt: n0 }))}
${bloco('Disco', 'Gravação média, em MB por segundo.', deitadas({ cats, series: [{ nome: 'Gravação', cor: 'var(--s1)', v: passos.map((p) => media(p.maq, 'grava')) }] }))}
${tempoTodo.length > 2 ? bloco('Processador ao longo do teste', 'Uso da máquina inteira, em %.', tracos({ series: [{ nome: 'Máquina', cor: 'var(--s1)', pts: tempoTodo.map((x) => [x.t - t0, x.cpu * 100]) }], teto: 100, buraco: 20, fmt: n0, fmtX: (v) => `${n0(v / 60)} min`, faixas: passos.map((p) => ({ de: p.inicio / 1000 - t0, ate: p.fim / 1000 - t0, nome: String(p.atendentes) })) })) : ''}
<section><h2>Números</h2><table><tr><th>Atendentes</th><th>Motores</th><th>Pedidos/s</th><th>Mensagens/min</th><th>Resposta p50</th><th>Resposta p95</th><th>Erros</th><th>Backup</th></tr>
${passos.map((p) => `<tr><td>${esc(nome(p))}</td><td>${p.motoresDe ? esc(p.motoresDe === p.motoresAte ? p.motoresDe : `${p.motoresDe} → ${p.motoresAte}`) : p.motores}</td><td>${n0(p.pedidosPorSegundo)}</td><td>${n0(p.mensagensPorMinuto)}</td><td>${tempo(p.tempos['resposta do atendente']?.p50 ?? 0)}</td><td>${tempo(t(p, 'resposta do atendente') ?? 0)}</td><td>${n1(p.erroPct)}%</td><td>${esc(p.backup)}</td></tr>`).join('')}</table></section></html>`;
writeFileSync(`${dir}/relatorio.html`, html);
console.log(`Gráficos: ${process.env.PASTA_REAL ?? dir}/relatorio.html`);
