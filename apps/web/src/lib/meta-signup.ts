'use client';

/**
 * Janela de conexão do WhatsApp da Meta (Embedded Signup).
 * O administrador faz login no Facebook, escolhe ou cria a conta do WhatsApp Business e o número;
 * a Meta devolve um código de uso único (trocado por token só no servidor) e os IDs escolhidos.
 */

export interface SignupConfig { enabled: boolean; appId?: string; configId?: string; graphVersion?: string }
export interface SignupResult { code: string; phoneNumberId: string; wabaId: string }

interface FbLoginResponse { authResponse?: { code?: string } | null; status?: string }
interface FbSdk {
  init(opts: { appId: string; autoLogAppEvents?: boolean; xfbml?: boolean; version: string }): void;
  login(cb: (r: FbLoginResponse) => void, opts: Record<string, unknown>): void;
}
declare global {
  interface Window { FB?: FbSdk; fbAsyncInit?: () => void }
}

let sdk: Promise<FbSdk> | null = null;

/** As regras de segurança que liberam o Facebook valem só quando o documento foi carregado em /admin/channels. */
export function openedOnChannels() {
  const entry = performance.getEntriesByType('navigation')[0]?.name;
  return !!entry && new URL(entry).pathname === '/admin/channels';
}

/** Carrega o SDK do Facebook só na tela de canais, e só quando a conexão rápida está ligada no servidor. */
export function loadFacebookSdk(cfg: SignupConfig): Promise<FbSdk> {
  if (sdk) return sdk;
  sdk = new Promise<FbSdk>((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB!.init({ appId: cfg.appId!, autoLogAppEvents: true, xfbml: false, version: cfg.graphVersion ?? 'v23.0' });
      resolve(window.FB!);
    };
    const s = document.createElement('script');
    s.src = 'https://connect.facebook.net/pt_BR/sdk.js';
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => {
      sdk = null;
      reject(new Error('Não foi possível carregar o Facebook. Confira se a rede libera connect.facebook.net e se algum bloqueador de anúncios está ativo.'));
    };
    document.body.appendChild(s);
  });
  return sdk;
}

function fromFacebook(origin: string) {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && (u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'));
  } catch {
    return false;
  }
}

/**
 * Abre a janela da Meta. Precisa ser chamada direto no clique (o navegador bloqueia janelas abertas depois).
 * Resolve com o código e os IDs, ou rejeita com uma mensagem em português.
 */
export function startWhatsAppSignup(fb: FbSdk, cfg: SignupConfig): Promise<SignupResult> {
  return new Promise((resolve, reject) => {
    let session: { phoneNumberId: string; wabaId: string } | null = null;
    let problem = '';
    let code = '';
    let done = false;

    const finish = () => {
      if (done || !code) return;
      if (!session) return;
      done = true;
      window.removeEventListener('message', onMessage);
      resolve({ code, ...session });
    };
    const fail = (msg: string) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      reject(new Error(msg));
    };

    // A janela da Meta avisa por postMessage qual conta e número foram escolhidos.
    function onMessage(e: MessageEvent) {
      if (!fromFacebook(e.origin)) return;
      let data: { type?: string; event?: string; data?: Record<string, string> };
      try { data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
      if (data.event?.startsWith('FINISH') && data.data?.phone_number_id && data.data?.waba_id) {
        session = { phoneNumberId: String(data.data.phone_number_id), wabaId: String(data.data.waba_id) };
        finish();
      } else if (data.event === 'CANCEL') {
        problem = data.data?.current_step ? `Conexão interrompida na etapa "${data.data.current_step}".` : 'Conexão cancelada.';
      } else if (data.event === 'ERROR') {
        problem = `A Meta informou um erro: ${data.data?.error_message ?? 'sem detalhes'}.`;
      }
    }
    window.addEventListener('message', onMessage);

    fb.login((r) => {
      code = r.authResponse?.code ?? '';
      if (!code) return fail(problem || 'Conexão cancelada antes de terminar.');
      if (session) return finish();
      // O aviso com o número às vezes chega logo depois do código.
      setTimeout(() => fail(problem || 'A Meta não informou o número escolhido. Tente de novo; se escolher só a conta, adicione um número nela.'), 8000);
    }, {
      config_id: cfg.configId,
      response_type: 'code',
      override_default_response_type: true,
      extras: { setup: {}, featureType: '', sessionInfoVersion: '3' },
    });
  });
}
