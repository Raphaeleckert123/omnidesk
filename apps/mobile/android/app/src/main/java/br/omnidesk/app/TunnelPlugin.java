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
import java.util.HashSet;
import java.util.Set;

/**
 * Modo de teste local: encaminha 127.0.0.1:PORTA do celular para SERVIDOR:PORTA (TCP puro, serve para HTTP e WebSocket).
 * O Android trata http://127.0.0.1 como origem segura, então o microfone (getUserMedia) funciona sem https.
 * Só aceita destino de rede privada, e só escuta no próprio celular (loopback).
 */
@CapacitorPlugin(name = "Tunnel")
public class TunnelPlugin extends Plugin {
    private final Set<Integer> active = new HashSet<>();

    private static boolean isPrivate(String h) {
        return h.equals("localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home") || h.endsWith(".internal")
            || h.matches("^(10\\.|127\\.|192\\.168\\.|169\\.254\\.|172\\.(1[6-9]|2\\d|3[01])\\.|100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.).*");
    }

    @PluginMethod
    public void start(PluginCall call) {
        final String host = call.getString("host", "");
        JSArray arr = call.getArray("ports");
        if (host == null || host.isEmpty() || arr == null || !isPrivate(host)) { call.reject("Destino inválido (só rede privada)"); return; }
        try {
            for (int i = 0; i < arr.length(); i++) listen(host, arr.getInt(i));
        } catch (Exception e) { call.reject("Falha ao abrir o túnel: " + e.getMessage()); return; }
        JSObject r = new JSObject(); r.put("ok", true); call.resolve(r);
    }

    private synchronized void listen(final String host, final int port) throws Exception {
        if (active.contains(port)) return;
        final ServerSocket ss = new ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"));
        active.add(port);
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
