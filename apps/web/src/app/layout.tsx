import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { AuthProvider } from '@/lib/auth';
import { THEME_BOOT, ThemeProvider } from '@/lib/theme';
import './globals.css';

export const metadata: Metadata = { title: 'OmniDesk', description: 'Central de atendimento omnichannel' };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Renderização dinâmica: necessária para o Next aplicar o nonce do CSP (ver src/proxy.ts).
  await connection();
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    // A classe do tema (dark/no-rgb) é posta antes da pintura pelo script abaixo
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
      </head>
      <body>
        <ThemeProvider>
          <AuthProvider>{children}</AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
