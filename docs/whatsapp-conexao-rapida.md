# WhatsApp em poucos cliques (conexão rápida)

Com a conexão rápida, o administrador de cada empresa clica em **Canais → Conectar WhatsApp**, entra com o
Facebook da empresa, escolhe (ou cria) a conta do WhatsApp Business e o número, e o canal já fica pronto:
o OmniDesk recebe o token, registra o número na Cloud API e liga o webhook sozinho. Ninguém copia IDs nem tokens.

Por trás, é o **Embedded Signup** da Meta. Quem oferece isso é o dono do servidor (a Vision Networks), com **um app
da Meta** que vale para todos os clientes. A conexão manual (colar tokens) continua disponível.

> Testado contra um servidor que imita a API da Meta, não contra a Meta real. Faça a primeira conexão com um
> número de teste antes de oferecer aos clientes.

## O que a Vision Networks precisa ter na Meta (uma vez)

1. **Portfólio empresarial verificado** no Meta Business Suite (Configurações da empresa → Central de segurança →
   Verificação da empresa). Sem a verificação, a Meta limita o app a contas de teste.
2. **App da Meta** do tipo *Empresa* em [developers.facebook.com](https://developers.facebook.com), ligado a esse
   portfólio, com os produtos **WhatsApp** e **Login do Facebook para Empresas**.
3. **Provedor de Tecnologia (Tech Provider)**: no app, em *WhatsApp → Início*, siga o cadastro de provedor de
   tecnologia. Faz parte pedir, na *Análise do app*, o **acesso avançado** às permissões
   `whatsapp_business_management` e `whatsapp_business_messaging` (a Meta pede um vídeo mostrando o uso;
   grave a tela de Canais fazendo a conexão).
4. **Configuração do Login do Facebook para Empresas**: em *Login do Facebook para Empresas → Configurações*,
   crie uma configuração do tipo **WhatsApp Embedded Signup** com as permissões acima. Copie o
   **ID da configuração**.
5. **Domínios permitidos**: nas configurações do Login do Facebook para Empresas, ligue *Login com o SDK do
   JavaScript* e adicione o endereço do painel (ex.: `https://painel.visionnetworks.com.br`) em
   **Domínios permitidos para o SDK do JavaScript** e nas **URIs de redirecionamento do OAuth válidas**.
   O painel precisa estar em HTTPS.
6. **Webhook do app**: em *WhatsApp → Configuração*, informe
   - URL de callback: `https://SEU_DOMINIO_DA_API/api/webhooks/whatsapp/app`
   - Token de verificação: o mesmo valor de `META_WEBHOOK_VERIFY_TOKEN` (abaixo)
   - Assine o campo **messages**.

   Cada número conectado também recebe a URL do próprio canal (a Meta permite isso por conta), mas o webhook do
   app é o endereço padrão e encaminha cada evento para o canal do número certo.
7. **Dados básicos do app** (*Configurações do app → Básico*): URL da política de privacidade, domínio do app e
   app em modo **Ao vivo**.

## No servidor do OmniDesk

No `.env` (ou nas variáveis da API):

| Variável | De onde vem |
|---|---|
| `META_APP_ID` | *Configurações do app → Básico → ID do app* |
| `META_APP_SECRET` | *Configurações do app → Básico → Chave secreta do app* (nunca vai para o navegador) |
| `META_SIGNUP_CONFIG_ID` | ID da configuração do passo 4 |
| `META_WEBHOOK_VERIFY_TOKEN` | Um texto que você inventa (`openssl rand -hex 16`) e cola também no passo 6 |

Reinicie a API (`docker compose ... up -d api`). Com os três primeiros definidos, o botão **Conectar WhatsApp**
aparece em Canais para os administradores de todas as empresas.

## Como fica para o cliente

1. **Canais → Conectar WhatsApp.** Abre a janela da Meta.
2. Entra com o Facebook, escolhe o portfólio, a conta do WhatsApp Business e o número (ou cadastra um número
   novo, que recebe um código por SMS ou ligação).
3. Ao fechar a janela, o canal aparece como *Conectado pelo Facebook* e já recebe mensagens.

Se o número já tinha **PIN de confirmação em duas etapas**, o canal mostra *Falta ativar o número* com um campo
para o PIN e o botão **Tentar de novo**. O mesmo botão refaz a ligação do webhook se ela falhar (por exemplo,
quando a API ainda não estava acessível pela internet).

## Segurança

- O código que a janela da Meta devolve vale uma vez e só vira token no servidor, com o app secret.
- O OmniDesk confere se o número escolhido pertence à conta que a pessoa autorizou, e não deixa o mesmo número
  em dois canais.
- O token e o PIN ficam criptografados no banco, como os demais segredos, e nunca são devolvidos ao painel.
- Mensagens chegam assinadas pela Meta com o app secret do servidor; canais manuais continuam usando o app
  secret de cada cliente, e o segredo do servidor não vale para eles.
- O painel só libera o Facebook (scripts, janela e conexões) na tela de Canais.
- Com o painel restrito à rede da empresa (`PANEL_ALLOWED_NETWORKS`), a conexão é feita de dentro da rede;
  os webhooks continuam públicos, como já eram.
