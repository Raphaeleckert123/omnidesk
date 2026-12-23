package br.omnidesk.app;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Looper;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginResult;
import java.util.Collections;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowWebView;

/** Usa o Capacitor de verdade: o que abre dentro do app, o que vai para o navegador do celular e quem tem função nativa. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, shadows = NavigationTest.SemServiceWorker.class)
public class NavigationTest {
    /** O Robolectric não simula service workers (o Capacitor só registra um cliente neles ao abrir). */
    @Implements(ServiceWorkerController.class)
    public static class SemServiceWorker {
        @Implementation
        protected static ServiceWorkerController getInstance() {
            return new ServiceWorkerController() {
                @Override public ServiceWorkerWebSettings getServiceWorkerWebSettings() { return null; }
                @Override public void setServiceWorkerClient(ServiceWorkerClient client) {}
            };
        }
    }

    private ActivityController<MainActivity> controller;
    private Bridge bridge;

    @Before
    public void abrirApp() {
        PackageInfo webview = new PackageInfo();
        webview.packageName = "com.google.android.webview";
        webview.versionName = "120.0.0.0";
        ShadowWebView.setCurrentWebViewPackage(webview);
        controller = Robolectric.buildActivity(MainActivity.class).create().start().resume();
        bridge = controller.get().getBridge();
        shadowOf(Looper.getMainLooper()).idle();
    }

    @After
    public void fechar() { if (controller != null) controller.pause().stop().destroy(); }

    private boolean permitir(String url, boolean tunel) throws Exception {
        final boolean[] ok = { false };
        JSObject data = new JSObject();
        data.put("url", url);
        data.put("tunel", tunel);
        PluginCall call = new PluginCall(null, "Servidor", PluginCall.CALLBACK_ID_DANGLING, "permitir", data) {
            @Override public void resolve(JSObject r) { ok[0] = true; }
            @Override public void reject(String msg) { ok[0] = false; }
        };
        ((ServerPlugin) bridge.getPlugin("Servidor").getInstance()).permitir(call);
        for (int i = 0; i < 5; i++) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10); }
        return ok[0];
    }

    /** true = o app carrega a página; false = saiu para o navegador do celular. */
    private boolean abreNoApp(String url) {
        boolean fora = bridge.launchIntent(Uri.parse(url));
        Intent i = shadowOf(controller.get()).getNextStartedActivity();
        if (fora) { assertNotNull(url, i); assertEquals(url, i.getDataString()); } else assertNull(url, i);
        return !fora;
    }

    @Test
    public void antesDeEscolherSoATelaDoApp() {
        assertTrue(abreNoApp("https://localhost/index.html#trocar"));
        assertFalse(abreNoApp("https://atendimento.empresa.com.br/"));
    }

    @Test
    public void depoisDeEscolherSoOServidor() throws Exception {
        assertTrue(permitir("https://atendimento.empresa.com.br/", false));
        assertTrue(abreNoApp("https://atendimento.empresa.com.br/inbox"));
        assertTrue("trocar de servidor", abreNoApp("https://localhost/index.html#trocar"));
        assertFalse(abreNoApp("https://golpe.com/"));
        assertFalse(abreNoApp("https://t.me/robo"));
        assertFalse(abreNoApp("http://atendimento.empresa.com.br/"));
    }

    @Test
    public void modoTesteLocal() throws Exception {
        assertTrue(permitir("http://192.168.0.10:3000/", true));
        assertTrue(abreNoApp("http://127.0.0.1:3000/"));
        assertTrue(abreNoApp("http://192.168.0.10:3001/api/media/x"));
        assertFalse(abreNoApp("http://192.168.0.11:3000/"));
    }

    @Test
    public void trocarDeServidorEsqueceOAnterior() throws Exception {
        assertTrue(permitir("https://um.empresa.com.br/", false));
        assertTrue(permitir("https://dois.empresa.com.br/", false));
        assertFalse(abreNoApp("https://um.empresa.com.br/"));
        assertFalse(permitir("http://sem-criptografia.com.br/", false));
        assertTrue(abreNoApp("https://dois.empresa.com.br/"));
    }

    @Test
    public void paginaDoServidorNaoMudaALista() throws Exception {
        assertTrue(permitir("https://atendimento.empresa.com.br/", false));
        bridge.getWebView().loadUrl("https://atendimento.empresa.com.br/");
        assertFalse(permitir("https://golpe.com/", false));
        assertFalse(abreNoApp("https://golpe.com/"));
    }

    @Test
    public void funcoesNativasSoParaATelaDoApp() {
        assertEquals(Collections.singleton("https://localhost"), bridge.getAllowedOriginRules());
    }
}
