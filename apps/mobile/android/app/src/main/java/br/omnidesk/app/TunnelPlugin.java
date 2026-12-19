package br.omnidesk.app;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * Modo de teste local: encaminha 127.0.0.1:PORTA do celular para SERVIDOR:PORTA (TCP puro, serve para HTTP e WebSocket).
 * O Android trata http://127.0.0.1 como origem segura, então o microfone (getUserMedia) funciona sem https.
 * Só aceita destino de rede privada, e só escuta no próprio celular (loopback).
 */
@CapacitorPlugin(name = "Tunnel")
public class TunnelPlugin extends Plugin {
    /** Só estas portas podem ser encaminhadas (painel, API e PABX web do OmniDesk). */
    private static final Set<Integer> ALLOWED_PORTS = new HashSet<>(Arrays.asList(80, 3000, 3001, 8088));
    private final Map<Integer, ServerSocket> active = new HashMap<>();

    /** Endereço IPv4 literal de rede privada (nome de host não vale: "192.168.x.com" é um domínio público). */
    private static boolean isPrivate(String h) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matcher(h);
        if (!m.matches()) return false;
        int[] o = new int[4];
        for (int i = 0; i < 4; i++) { o[i] = Integer.parseInt(m.group(i + 1)); if (o[i] > 255) return false; }
        return o[0] == 10 || o[0] == 127 || (o[0] == 192 && o[1] == 168) || (o[0] == 169 && o[1] == 254)
            || (o[0] == 172 && o[1] >= 16 && o[1] <= 31) || (o[0] == 100 && o[1] >= 64 && o[1] <= 127);
    }

    /** Só a tela de conexão do próprio app (https://localhost) pode abrir o túnel; uma página carregada do servidor não. */
    @PluginMethod
    public void start(final PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            String url = getBridge().getWebView().getUrl();
            if (url == null || !(url.equals("https://localhost") || url.startsWith("https://localhost/"))) { call.reject("Origem não permitida"); return; }
            new Thread(() -> open(call), "omnidesk-tunnel-open").start();
        });
    }

    private void open(PluginCall call) {
        final String host = call.getString("host", "");
        JSArray arr = call.getArray("ports");
        if (host == null || host.isEmpty() || arr == null || !isPrivate(host)) { call.reject("Destino inválido (só IP de rede privada)"); return; }
        try {
            for (int i = 0; i < arr.length(); i++) if (!ALLOWED_PORTS.contains(arr.getInt(i))) { call.reject("Porta não permitida"); return; }
            stopAll();
            for (int i = 0; i < arr.length(); i++) listen(host, arr.getInt(i));
        } catch (Exception e) { call.reject("Falha ao abrir o túnel: " + e.getMessage()); return; }
        JSObject r = new JSObject(); r.put("ok", true); call.resolve(r);
    }

    /** Encerra os túneis abertos (trocar de servidor ou sair do app). */
    @PluginMethod
    public void stop(PluginCall call) {
        stopAll();
        JSObject r = new JSObject(); r.put("ok", true); call.resolve(r);
    }

    private synchronized void stopAll() {
        for (ServerSocket ss : active.values()) { try { ss.close(); } catch (Exception ignored) { } }
        active.clear();
    }

    private synchronized void listen(final String host, final int port) throws Exception {
        if (active.containsKey(port)) return;
        final ServerSocket ss = new ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"));
        active.put(port, ss);
        Thread t = new Thread(() -> {
            while (!ss.isClosed()) {
                try {
                    final Socket c = ss.accept();
                    new Thread(() -> {
                        try {
                            Socket s = new Socket();
                            s.connect(new java.net.InetSocketAddress(host, port), 8000);
                            pipe(c, s); pipe(s, c);
                        } catch (Exception e) { try { c.close(); } catch (Exception ignored) { } }
                    }).start();
                } catch (Exception e) { break; }
            }
        }, "omnidesk-tunnel-" + port);
        t.setDaemon(true); t.start();
    }

    private static void pipe(final Socket from, final Socket to) {
        Thread t = new Thread(() -> {
            byte[] buf = new byte[16384];
            try {
                InputStream in = from.getInputStream(); OutputStream out = to.getOutputStream();
                int n;
                while ((n = in.read(buf)) >= 0) { out.write(buf, 0, n); out.flush(); }
            } catch (Exception ignored) {
            } finally {
                try { from.close(); } catch (Exception ignored) { }
                try { to.close(); } catch (Exception ignored) { }
            }
        });
        t.setDaemon(true); t.start();
    }
}
