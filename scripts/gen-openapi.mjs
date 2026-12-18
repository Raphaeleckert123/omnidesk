// Gera docs/openapi.json a partir do código (rode depois de `npm run build` na API): node scripts/gen-openapi.mjs
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
// Valores aleatórios descartáveis só para o código carregar; nada é gravado e nenhuma conexão é aberta.
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('base64');
for (const k of ['JWT_ACCESS_SECRET', 'WEBCHAT_JWT_SECRET']) process.env[k] = randomBytes(48).toString('base64');
process.env.DATABASE_URL ??= 'postgres://x:x@localhost/x';
const { openApiDocument } = await import(new URL('../apps/api/dist/integrations/openapi.js', import.meta.url));
writeFileSync(new URL('../docs/openapi.json', import.meta.url), JSON.stringify(openApiDocument(), null, 2) + '\n');
console.log('docs/openapi.json atualizado');
