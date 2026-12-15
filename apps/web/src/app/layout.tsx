import type { Metadata } from 'next';
import { connection } from 'next/server';
import { AuthProvider } from '@/lib/auth';
import './globals.css';

export const metadata: Metadata = { title: 'OmniDesk', description: 'Central de atendimento omnichannel' };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Renderização dinâmica: necessária para o Next aplicar o nonce do CSP (ver src/proxy.ts).
  await connection();
  return (
    <html lang="pt-BR">
      <body>
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
