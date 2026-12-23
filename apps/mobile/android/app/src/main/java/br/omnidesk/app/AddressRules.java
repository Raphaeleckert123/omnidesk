package br.omnidesk.app;

import java.net.URI;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Regras de endereço do aplicativo. Sem nada do Android aqui, para poderem ser testadas sozinhas. */
final class AddressRules {
    private static final Pattern IPV4 = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");

    private AddressRules() {}

    /** Endereço IPv4 literal de rede privada (nome de host não vale: "192.168.x.com" é um domínio público). */
    static boolean isPrivate(String h) {
        Matcher m = IPV4.matcher(h);
        if (!m.matches()) return false;
        int[] o = new int[4];
        for (int i = 0; i < 4; i++) { o[i] = Integer.parseInt(m.group(i + 1)); if (o[i] > 255) return false; }
        return o[0] == 10 || o[0] == 127 || (o[0] == 192 && o[1] == 168) || (o[0] == 169 && o[1] == 254)
            || (o[0] == 172 && o[1] >= 16 && o[1] <= 31) || (o[0] == 100 && o[1] >= 64 && o[1] <= 127);
    }

    /** A página aberta é a tela do próprio app? Só ela pode chamar as funções nativas. */
    static boolean isAppPage(String url) {
        return url != null && (url.equals("https://localhost") || url.startsWith("https://localhost/"));
    }

    /** https vale para qualquer servidor; http (sem criptografia) só dentro da rede privada. */
    private static boolean schemeOk(String scheme, String host) {
        return "https".equalsIgnoreCase(scheme) || ("http".equalsIgnoreCase(scheme) && (isPrivate(host) || host.equals("localhost")));
    }

    /** Nome (ou IP) do servidor escolhido na tela de conexão, ou null se o endereço não serve. */
    static String serverHost(String url) {
        try {
            URI u = new URI(url);
            if (u.getHost() == null || u.getUserInfo() != null) return null;
            String host = u.getHost().toLowerCase(Locale.ROOT);
            return schemeOk(u.getScheme(), host) ? host : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** O endereço abre dentro do app? Só o servidor escolhido; o resto vai para o navegador do celular. */
    static boolean opensInApp(String scheme, String host, Set<String> servers) {
        if (scheme == null || host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        return servers.contains(h) && schemeOk(scheme, h);
    }
}
