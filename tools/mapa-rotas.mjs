// Lista TODAS as rotas da API com a proteção de cada uma (lida dos decoradores, sem subir banco).
import { randomBytes } from 'node:crypto'; const rnd = (n) => randomBytes(n).toString('base64'); process.env.JWT_ACCESS_SECRET ??= rnd(48); process.env.WEBCHAT_JWT_SECRET ??= rnd(48); process.env.DATA_ENCRYPTION_KEY ??= rnd(32); process.env.DATABASE_URL ??= 'postgres://x@localhost/x'; process.env.REDIS_URL ??= 'redis://localhost';
// Uso: node tools/mapa-rotas.mjs [--json]   (precisa de `npm run build` na API antes)
await import(new URL('../apps/api/node_modules/reflect-metadata/Reflect.js', import.meta.url));
const { AppModule } = await import(new URL('../apps/api/dist/app.module.js', import.meta.url));
const RequestMethod = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];
const rows = [];
const ctrls = Reflect.getMetadata('controllers', AppModule) ?? [];
for (const C of ctrls) {
  const base = Reflect.getMetadata('path', C);
  const prefixes = [].concat(base ?? '');
  for (const name of Object.getOwnPropertyNames(C.prototype)) {
    const h = C.prototype[name];
    if (typeof h !== 'function' || name === 'constructor') continue;
    const m = Reflect.getMetadata('method', h);
    if (m === undefined) continue;
    const get = (k) => Reflect.getMetadata(k, h) ?? Reflect.getMetadata(k, C);
    const paths = [].concat(Reflect.getMetadata('path', h) ?? '');
    for (const pre of prefixes) for (const p of paths) {
      const path = '/api/' + [pre, p].map((s) => String(s).replace(/^\/|\/$/g, '')).filter(Boolean).join('/');
      rows.push({
        method: RequestMethod[m], path, controller: C.name + '.' + name,
        public: !!get('isPublic'), roles: get('roles') ?? [], can: get('can') ?? [], apiScope: get('apiScope') ?? null,
      });
    }
  }
}
rows.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 1));
else for (const r of rows) console.log(`${r.method.padEnd(6)} ${r.path.padEnd(55)} ${r.public ? 'PÚBLICA' : r.apiScope ? 'chave:' + r.apiScope : 'login' + (r.roles.length ? ' perfil:' + r.roles : '') + (r.can.length ? ' perm:' + r.can : '')}`);
