import { getAccessToken } from './api';

/** Baixa um arquivo de um endpoint autenticado da API (o token não vai pela URL). */
export async function downloadFile(path: string, filename: string) {
  const res = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getAccessToken()}` }, credentials: 'same-origin' });
  if (!res.ok) throw new Error('Não consegui baixar o arquivo.');
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
