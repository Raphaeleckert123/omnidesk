package br.omnidesk.app;

import static org.junit.Assert.*;

import java.util.Collections;
import java.util.Set;
import org.junit.Test;

public class AddressRulesTest {
    private static final Set<String> SERVER = Collections.singleton("atendimento.empresa.com.br");

    @Test
    public void servidorEscolhido() {
        assertEquals("atendimento.empresa.com.br", AddressRules.serverHost("https://Atendimento.Empresa.com.br/"));
        assertEquals("192.168.0.10", AddressRules.serverHost("http://192.168.0.10:3000/"));
        for (String ruim : new String[] {
            "", "x", "http://empresa.com.br/", "http://192.168.evil.com/", "javascript:alert(1)", "file:///etc/hosts",
            "https://user:pw@empresa.com.br/", "http://8.8.8.8/"
        }) assertNull(ruim, AddressRules.serverHost(ruim));
    }

    @Test
    public void soOServidorAbreNoApp() {
        assertTrue(AddressRules.opensInApp("https", "atendimento.empresa.com.br", SERVER));
        assertTrue(AddressRules.opensInApp("https", "ATENDIMENTO.empresa.com.br", SERVER));
        assertFalse("sem criptografia", AddressRules.opensInApp("http", "atendimento.empresa.com.br", SERVER));
        assertFalse(AddressRules.opensInApp("https", "atendimento.empresa.com.br.golpe.com", SERVER));
        assertFalse(AddressRules.opensInApp("https", "empresa.com.br", SERVER));
        assertFalse(AddressRules.opensInApp("intent", "atendimento.empresa.com.br", SERVER));
        assertFalse(AddressRules.opensInApp("tel", null, SERVER));
        assertFalse(AddressRules.opensInApp("https", "golpe.com", Collections.emptySet()));
        assertTrue(AddressRules.opensInApp("http", "192.168.0.10", Collections.singleton("192.168.0.10")));
    }

    @Test
    public void soATelaDoAppChamaFuncoesNativas() {
        assertTrue(AddressRules.isAppPage("https://localhost/index.html#trocar"));
        assertFalse(AddressRules.isAppPage(null));
        assertFalse(AddressRules.isAppPage("https://localhost.golpe.com/"));
        assertFalse(AddressRules.isAppPage("http://localhost/"));
        assertFalse(AddressRules.isAppPage("https://atendimento.empresa.com.br/"));
    }
}
