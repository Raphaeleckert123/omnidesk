import { BadRequestException } from '@nestjs/common';

/** Planilha CSV (Excel exporta com ";" no Brasil, outros com ","). Aspas e quebras de linha dentro de aspas. */
export function parseCsv(text: string, maxRows = 20_000): { headers: string[]; rows: Record<string, string>[] } {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim())) out.push(row);
      row = [];
      if (out.length > maxRows + 1) throw new BadRequestException(`A planilha passa de ${maxRows} linhas`);
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) out.push(row);
  if (out.length < 2) throw new BadRequestException('A planilha precisa de uma linha de cabeçalho e pelo menos um contato');
  const headers = out[0]!.map((h) => normalizeHeader(h));
  const rows = out.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim().slice(0, 500)])));
  return { headers, rows };
}

/** "Telefone Celular" → "telefone_celular"; sem acentos, para usar como {{campo}}. */
export function normalizeHeader(h: string) {
  return h.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'coluna';
}

const PHONE_COLS = ['telefone', 'celular', 'whatsapp', 'fone', 'phone', 'numero', 'telefone_celular', 'tel'];
const NAME_COLS = ['nome', 'name', 'cliente', 'nome_completo', 'razao_social'];
const DOC_COLS = ['documento', 'cpf', 'cnpj', 'cpf_cnpj', 'doc'];
const pick = (row: Record<string, string>, cols: string[]) => cols.map((c) => row[c]).find((v) => v?.trim()) ?? '';

/** Campos padrão de uma linha: nome, telefone e documento (pelos nomes de coluna mais comuns). */
export function standardFields(row: Record<string, string>) {
  return { name: pick(row, NAME_COLS), phone: pick(row, PHONE_COLS), document: pick(row, DOC_COLS) };
}
