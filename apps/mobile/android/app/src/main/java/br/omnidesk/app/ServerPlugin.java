package br.omnidesk.app;

import android.net.Uri;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

/**
 * Deixa abrir dentro do app só o servidor escolhido na tela de conexão. Qualquer outro site abre no navegador do
 * celular, onde não alcança a sessão nem as funções nativas do app. (O endereço só é conhecido em uso, por isso não
 * dá para usar o "allowNavigation" do Capacitor, que é fixo e ainda entregaria as funções nativas às páginas liberadas.)
 */
@CapacitorPlugin(name = "Servidor")
public class ServerPlugin extends Plugin {
    private volatile Set<String> servers = Collections.emptySet();

    @PluginMethod
    public void permitir(final PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            if (!AddressRules.isAppPage(getBridge().getWebView().getUrl())) { call.reject("Origem não permitida"); return; }
            String host = AddressRules.serverHost(call.getString("url", ""));
            if (host == null) { call.reject("Endereço de servidor inválido"); return; }
            // No modo teste local o painel abre por 127.0.0.1, e os anexos pelo endereço do servidor.
            servers = Boolean.TRUE.equals(call.getBoolean("tunel", false))
                ? new HashSet<>(Arrays.asList(host, "127.0.0.1")) : Collections.singleton(host);
            JSObject r = new JSObject(); r.put("ok", true); call.resolve(r);
        });
    }

    /** false = abre no app; null = regra padrão do Capacitor (a tela do app abre aqui, o resto no navegador do celular). */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        return AddressRules.opensInApp(url.getScheme(), url.getHost(), servers) ? Boolean.FALSE : null;
    }
}
