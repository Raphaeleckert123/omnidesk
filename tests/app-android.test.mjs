// App Android: confere os arquivos do PWA e do projeto Capacitor (estático, sem API nem SDK Android).
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const R = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) fails++; };
const read = (p) => readFileSync(resolve(R, p), 'utf8');

// PWA
const manifest = read('apps/web/src/app/manifest.ts');
check(/display: 'standalone'/.test(manifest), 'PWA: manifesto em modo standalone');
for (const f of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
  const p = resolve(R, 'apps/web/public', f);
  const png = existsSync(p) && readFileSync(p).subarray(1, 4).toString() === 'PNG';
  check(png && manifest.includes(`/${f}`), `PWA: ${f} existe e está no manifesto`);
}
check(/themeColor/.test(read('apps/web/src/app/layout.tsx')), 'PWA: viewport com themeColor');

// Painel responsivo
const shell = read('apps/web/src/app/(app)/layout.tsx');
check(/md:hidden/.test(shell) && /Abrir menu/.test(shell), 'Painel: menu vira gaveta no celular');
check(/md:hidden/.test(read('apps/web/src/app/(app)/inbox/page.tsx')), 'Painel: lista e conversa em telas separadas no celular');

// Capacitor
const cfg = JSON.parse(read('apps/mobile/capacitor.config.json'));
check(cfg.appId === 'br.omnidesk.app' && cfg.webDir === 'www', 'Capacitor: appId e webDir');
check(cfg.server?.androidScheme === 'https', 'Capacitor: esquema https (contexto seguro para o microfone)');
check(cfg.appendUserAgent === 'OmniDeskApp', 'Capacitor: user-agent identifica o app');
check(read('apps/web/src/app/login/page.tsx').includes('OmniDeskApp'), 'Login: "Trocar servidor" só no app');
const m = read('apps/mobile/android/app/src/main/AndroidManifest.xml');
check(/RECORD_AUDIO/.test(m) && /INTERNET/.test(m), 'Android: permissões de internet e microfone');
check(/allowBackup="false"/.test(m), 'Android: backup do sistema desligado (sessão não vai para a nuvem do Google)');
const www = read('apps/mobile/www/index.html');
check(/'https:\/\/'\) \+ v/.test(www) && /isPrivate/.test(www), 'Tela de conexão (domínio ou IP): https por padrão, http só em rede privada');

check(/type="text"/.test(www) && /id="u"[^>]*type="text"/.test(www) || /<input id="u" type="text"/.test(www), 'Tela de conexão aceita IP:porta (campo de texto, não type=url)');
check(/isPrivate\(h\) \? 'http:\/\/'/.test(www), 'IP da rede interna sem protocolo usa http');

const px = read('apps/web/src/proxy.ts');
check(/!isHttps \? \[\] : \['upgrade-insecure-requests'\]/.test(px), 'CSP: upgrade-insecure-requests só quando a página veio por https (painel por http://IP carrega)');
check(/hostname = host/.test(px) && /location\.hostname/.test(read('apps/web/src/lib/origin.ts')), 'Tempo real acompanha o endereço pelo qual o painel foi aberto');

check(!cfg.server?.allowNavigation && !cfg.server?.url, 'Capacitor: sem lista fixa de sites liberados (as páginas liberadas ganhariam as funções nativas)');
const srv = read('apps/mobile/android/app/src/main/java/br/omnidesk/app/ServerPlugin.java');
check(/shouldOverrideLoad/.test(srv) && /AddressRules\.isAppPage/.test(srv) && /registerPlugin\(ServerPlugin/.test(read('apps/mobile/android/app/src/main/java/br/omnidesk/app/MainActivity.java')) && /S\.permitir\(/.test(www), 'App: só o servidor escolhido abre dentro do app; outros sites vão para o navegador do celular');

const tun = read('apps/mobile/android/app/src/main/java/br/omnidesk/app/TunnelPlugin.java');
check(/getByName\("127\.0\.0\.1"\)/.test(tun) && /isPrivate\(host\)/.test(tun), 'Túnel de teste: escuta só em 127.0.0.1 e só aceita destino de rede privada');
check(/registerPlugin\(TunnelPlugin/.test(read('apps/mobile/android/app/src/main/java/br/omnidesk/app/MainActivity.java')) && /Modo teste local/.test(www), 'Túnel de teste ligado ao app e à tela de conexão');

// Nada sensível versionado
const ig = read('.gitignore') + read('apps/mobile/android/.gitignore');
check(/\.apk/.test(ig) && /local\.properties/.test(ig), 'APK e local.properties fora do git');
check(existsSync(resolve(R, '.github/workflows/android.yml')) && /assembleDebug/.test(read('.github/workflows/android.yml')), 'Workflow que gera o APK');

// ---- Auditoria externa: túnel e host privado
{
  const src = www.slice(www.indexOf('function isPrivate'), www.indexOf('function normalize'));
  const isPrivate = new Function(`${src}; return isPrivate;`)();
  const sim = ['192.168.0.10', '10.0.0.5', '172.16.5.5', '172.31.255.1', '100.64.0.20', '127.0.0.1', 'localhost'];
  const nao = ['192.168.evil.com', '10.evil.com', '172.16.evil.com', '169.254.evil.com', 'servidor.lan', 'casa.local', '300.1.1.1', '8.8.8.8', '172.32.0.1', '192.168.1', '192.168.1.1.evil.com'];
  check(sim.every(isPrivate), 'app: IPs de rede privada são reconhecidos');
  check(nao.every((h) => !isPrivate(h)), 'app: domínio que só começa com número de rede privada (192.168.evil.com) NÃO é privado, nome .lan/.local também não', nao.filter(isPrivate).join(','));
  check(/Origem não permitida/.test(tun) && /AddressRules\.isAppPage/.test(tun) && /equals\("https:\/\/localhost"\)/.test(read('apps/mobile/android/app/src/main/java/br/omnidesk/app/AddressRules.java')), 'túnel: só a tela do próprio app (https://localhost) pode abrir; página do servidor não');
  check(/ALLOWED_PORTS/.test(tun) && /Porta não permitida/.test(tun), 'túnel: só portas do OmniDesk (80, 3000, 3001, 8088)');
  check(/public void stop\(/.test(tun) && /stopAll\(\)/.test(tun), 'túnel: dá para encerrar os túneis (trocar de servidor)');
  check(!/endsWith\("\.(lan|local|home|internal)"\)/.test(tun), 'túnel: nome de host não vale como "privado", só IPv4 literal');
  const wf = read('.github/workflows/android.yml');
  check(/assembleRelease/.test(wf) && /ANDROID_KEYSTORE_BASE64/.test(wf) && /signed == 'true'/.test(wf), 'workflow: APK de release assinado com a chave do dono quando os segredos existem');
  check(/signingConfigs/.test(read('apps/mobile/android/app/build.gradle')) && !/storePassword ['"]/.test(read('apps/mobile/android/app/build.gradle')), 'gradle: assinatura lê variáveis de ambiente, nenhuma senha no repositório');
}

process.exit(fails ? 1 : 0);
