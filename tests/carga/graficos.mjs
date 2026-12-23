// Gráficos do teste de carga, em SVG, a partir do que o carga.sh gravou (resultados.jsonl, uso.txt e maquina.txt).
import { existsSync, readFileSync } from 'node:fs';

const linhas = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const MB = { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 };
export const NOMES = { api: 'Motor', postgres: 'Banco de dados', redis: 'Redis', carga: 'Simulador do teste', backup: 'Backup', asterisk: 'Asterisk (voz)', sipp: 'Simulador do teste' };
// Cor fixa por componente (paleta conferida para daltonismo), a mesma em todos os gráficos.
export const COR = { api: 'var(--s1)', postgres: 'var(--s2)', backup: 'var(--s3)', redis: 'var(--s4)', carga: 'var(--cinza)' };
export const n0 = (v) => Math.round(v).toLocaleString('pt-BR');
export const n1 = (v) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
export const tempo = (ms) => (ms >= 1000 ? `${n1(ms / 1000)} s` : `${n0(ms)} ms`);

export function carregar(dir) {
  const uso = []; // { t, nome, cpu (núcleos), mem (MB) }, com os motores somados
  const junta = new Map();
  for (const l of linhas(`${dir}/uso.txt`)) {
    const [t, nome, cpu, mem] = l.split('|'); const m = /^([\d.]+)(\w+)/.exec(mem ?? ''); if (!m || !(parseFloat(cpu) >= 0)) continue;
    const k = `${t}|${nome}`; let p = junta.get(k); if (!p) { p = { t: Number(t), nome, cpu: 0, mem: 0 }; junta.set(k, p); uso.push(p); }
    p.cpu += parseFloat(cpu) / 100; p.mem += Number(m[1]) * (MB[m[2]] ?? 0);
  }
  const maquina = []; let ant = null; // núcleos em uso, memória e disco da máquina inteira
  for (const l of linhas(`${dir}/maquina.txt`)) {
    const [t, busy, all, mem, r, w] = l.split('|').map(Number);
    if (ant && t > ant.t) { const s = t - ant.t; maquina.push({ t, cpu: (busy - ant.busy) / Math.max(1, all - ant.all), mem: mem / 1024, le: (r - ant.r) / 2048 / s, grava: (w - ant.w) / 2048 / s }); }
    ant = { t, busy, all, r, w };
  }
  return { passos: linhas(`${dir}/resultados.jsonl`).map((l) => JSON.parse(l)), uso, maquina };
}

const escala = (max) => { if (!(max > 0)) return { max: 1, passo: 0.5 }; const p = 10 ** Math.floor(Math.log10(max)); const passo = [0.2, 0.25, 0.5, 1, 2].map((k) => k * p).find((x) => max / x <= 5) ?? p * 2; return { max: Math.ceil(max / passo - 1e-9) * passo, passo }; };
const eixoY = (y, L, R, e, fmt) => { let s = ''; for (let v = 0; v <= e.max + 1e-9; v += e.passo) s += `<line x1="${L}" x2="${R}" y1="${y(v)}" y2="${y(v)}" class="${v ? 'grade' : 'base'}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" class="eixo">${fmt(v)}</text>`; return s; };
export const legenda = (itens) => (itens.length < 2 ? '' : `<div class="legenda">${itens.map((i) => `<span><i style="background:${i.cor}"></i>${i.nome}</span>`).join('')}</div>`);

/** Barras: um grupo por categoria; `empilha` soma as séries na mesma coluna. */
export function barras({ cats, series, fmt = n1, empilha = false, teto, W = 680, H = 250, limite, rotulos = true, xTitulo = '' }) {
  const L = 48, R = W - 8, T = 22, B = H - (xTitulo ? 44 : 28), tot = (i) => series.reduce((a, s) => a + (s.v[i] ?? 0), 0);
  const e = escala(teto ?? Math.max(limite?.v ?? 0, ...cats.map((_, i) => (empilha ? tot(i) : Math.max(...series.map((s) => s.v[i] ?? 0))))));
  const y = (v) => B - (Math.min(v, e.max) / e.max) * (B - T), g = (R - L) / cats.length, k = empilha ? 1 : series.length, bw = Math.min(56, (g * 0.7) / k);
  let s = eixoY(y, L, R, e, fmt);
  cats.forEach((c, i) => {
    const cx = L + g * (i + 0.5); let base = 0;
    series.forEach((se, j) => {
      const v = se.v[i]; if (v == null) return;
      const x = empilha ? cx - bw / 2 : cx - (bw * k) / 2 + j * bw, y1 = y(base + v), y0 = y(base), h = Math.max(0, y0 - y1 - (empilha && base ? 2 : 0));
      const topo = !empilha || !series.slice(j + 1).some((z) => (z.v[i] ?? 0) > 0), r = topo ? Math.min(4, h, bw / 2) : 0, xa = x + 1, xb = x + bw - 1;
      if (h > 0) s += `<path d="M${xa},${y1 + h}V${y1 + r}q0,${-r} ${r},${-r}H${xb - r}q${r},0 ${r},${r}V${y1 + h}Z" fill="${se.cor}"><title>${c}: ${se.nome} ${fmt(v)}</title></path>`;
      if (rotulos && !empilha) s += `<text x="${x + bw / 2}" y="${y1 - 6}" text-anchor="middle" class="valor">${v > e.max ? '▲ ' : ''}${fmt(v)}</text>`;
      if (empilha) base += v;
    });
    if (rotulos && empilha) s += `<text x="${cx}" y="${y(tot(i)) - 6}" text-anchor="middle" class="valor">${fmt(tot(i))}</text>`;
    s += `<text x="${cx}" y="${B + 17}" text-anchor="middle" class="eixo">${c}</text>`;
  });
  if (limite) s += `<line x1="${L}" x2="${R}" y1="${y(limite.v)}" y2="${y(limite.v)}" class="limite"/><text x="${R}" y="${y(limite.v) - 5}" text-anchor="end" class="eixo">${limite.nome}</text>`;
  if (xTitulo) s += `<text x="${(L + R) / 2}" y="${H - 6}" text-anchor="middle" class="eixo">${xTitulo}</text>`;
  return `${legenda(series)}<svg viewBox="0 0 ${W} ${H}" role="img">${s}</svg>`;
}

/** Barras deitadas: nomes compridos à esquerda e o valor na ponta. `teto` corta a barra que passa muito das outras (▶). */
export function deitadas({ cats, series, fmt = n1, empilha = false, teto, limite, W = 680, L = Math.max(90, 18 + 6.3 * Math.max(...cats.map((c) => c.length))) }) {
  const R = W - 62, T = 8, bh = empilha ? 18 : 13, passo = empilha ? 32 : series.length * bh + 14, B = T + cats.length * passo, H = B + (limite ? 38 : 24);
  const tot = (i) => series.reduce((a, s) => a + (s.v[i] ?? 0), 0), e = escala(teto ?? Math.max(limite?.v ?? 0, ...cats.map((_, i) => (empilha ? tot(i) : Math.max(...series.map((s) => s.v[i] ?? 0)))))), x = (v) => L + (Math.min(v, e.max) / e.max) * (R - L);
  let s = ''; for (let v = 0; v <= e.max + 1e-9; v += e.passo) s += `<line x1="${x(v)}" x2="${x(v)}" y1="${T}" y2="${B}" class="${v ? 'grade' : 'base'}"/><text x="${x(v)}" y="${B + 16}" text-anchor="middle" class="eixo">${fmt(v)}</text>`;
  cats.forEach((c, i) => {
    const y0 = T + i * passo + (passo - (empilha ? bh : bh * series.length)) / 2; let base = 0;
    s += `<text x="${L - 10}" y="${T + (i + 0.5) * passo + 4}" text-anchor="end" class="nome">${c}</text>`;
    series.forEach((se, j) => {
      const v = se.v[i]; if (v == null) return;
      const ya = y0 + (empilha ? 0 : j * bh) + 1, h = bh - 2, xa = x(base) + (empilha && base ? 2 : 0), w = Math.max(0, x(base + v) - xa), r = !empilha || !series.slice(j + 1).some((z) => (z.v[i] ?? 0) > 0) ? Math.min(4, w, h / 2) : 0;
      if (w > 0) s += `<path d="M${xa},${ya}H${xa + w - r}q${r},0 ${r},${r}V${ya + h - r}q0,${r} ${-r},${r}H${xa}Z" fill="${se.cor}"><title>${c}: ${se.nome} ${fmt(v)}</title></path>`;
      if (empilha) base += v; else s += `<text x="${x(v) + 6}" y="${ya + h / 2 + 4}" class="valor">${v > e.max ? '▶ ' : ''}${fmt(v)}</text>`;
    });
    if (empilha) s += `<text x="${x(base) + 6}" y="${y0 + bh / 2 + 4}" class="valor">${fmt(base)}</text>`;
  });
  if (limite) s += `<line x1="${x(limite.v)}" x2="${x(limite.v)}" y1="${T}" y2="${B}" class="limite"/><text x="${x(limite.v)}" y="${B + 32}" text-anchor="middle" class="eixo">${limite.nome}</text>`;
  return `${legenda(series)}<svg viewBox="0 0 ${W} ${H}" role="img">${s}</svg>`;
}

/** Linhas no tempo ou por quantidade. series: [{ nome, cor, pts: [[x, y]] }]; faixas: [{ de, ate, nome }]. */
export function tracos({ series, fmt = n1, fmtX = n0, W = 680, H = 230, teto, limite, faixas = [], xTitulo = '', marcas = false, buraco = Infinity }) {
  const L = 48, R = W - 12, T = faixas.length ? 26 : 14, B = H - (xTitulo ? 44 : 26), xs = series.flatMap((s) => s.pts.map((p) => p[0])), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const e = escala(teto ?? Math.max(limite?.v ?? 0, ...series.flatMap((s) => s.pts.map((p) => p[1]))));
  const x = (v) => L + ((v - x0) / Math.max(1e-9, x1 - x0)) * (R - L), y = (v) => B - (Math.min(v, e.max) / e.max) * (B - T);
  let livre = 0;
  let s = faixas.map((f) => { const a = x(Math.max(x0, f.de)), cabe = a >= livre; if (cabe) livre = a + f.nome.length * 6.5 + 10; return `<rect x="${a}" y="${T}" width="${Math.max(0, x(Math.min(x1, f.ate)) - a)}" height="${B - T}" class="faixa"/>${cabe ? `<text x="${a}" y="${T - 8}" class="eixo">${f.nome}</text>` : ''}`; }).join('') + eixoY(y, L, R, e, fmt);
  const cortesX = marcas ? [...new Set(xs)] : Array.from({ length: 6 }, (_, i) => x0 + ((x1 - x0) * i) / 5);
  for (const v of cortesX) s += `<text x="${x(v)}" y="${B + 17}" text-anchor="${!marcas && v === x1 ? 'end' : 'middle'}" class="eixo">${fmtX(v)}</text>`;
  if (limite) s += `<line x1="${L}" x2="${R}" y1="${y(limite.v)}" y2="${y(limite.v)}" class="limite"/><text x="${L + 6}" y="${y(limite.v) - 5}" class="eixo">${limite.nome}</text>`;
  for (const se of series) {
    s += `<path d="${se.pts.map(([a, b], i) => `${i && a - se.pts[i - 1][0] <= buraco ? 'L' : 'M'}${x(a).toFixed(1)},${y(b).toFixed(1)}`).join('')}" fill="none" stroke="${se.cor}" stroke-width="2" stroke-linejoin="round"/>`;
    if (marcas) for (const [a, b] of se.pts) s += `<circle cx="${x(a)}" cy="${y(b)}" r="4" fill="${se.cor}" class="anel"><title>${se.nome}, ${fmtX(a)}: ${fmt(b)}</title></circle>${b > e.max ? `<text x="${x(a) - 8}" y="${y(b) + 4}" text-anchor="end" class="valor">▲ ${fmt(b)}</text>` : ''}`;
  }
  if (xTitulo) s += `<text x="${(L + R) / 2}" y="${H - 6}" text-anchor="middle" class="eixo">${xTitulo}</text>`;
  return `${legenda(series)}<svg viewBox="0 0 ${W} ${H}" role="img">${s}</svg>`;
}

export const ESTILO = `:root{color-scheme:light;--fundo:#fff;--tinta:#191919;--tinta2:#666;--grade:#e8e8e8;--base:#bdbdbd;--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--cinza:#a9adb3}
svg{width:100%;height:auto;display:block}svg text{font:11px system-ui,"Liberation Sans",sans-serif;fill:var(--tinta2)}svg .valor{fill:var(--tinta);font-weight:600}svg .nome{fill:var(--tinta)}
.grade{stroke:var(--grade)}.base{stroke:var(--base)}.limite{stroke:var(--tinta2);stroke-dasharray:4 3}.faixa{fill:#00b894;opacity:.12}.anel{stroke:var(--fundo);stroke-width:2}
.legenda{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--tinta2);margin:2px 0 4px}.legenda i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px}`;
