# Canal oficial do WhatsApp com número fixo real

Guia para colocar o OmniDesk em **produção** no WhatsApp oficial (Cloud API da Meta), com um número fixo de verdade, incluindo as **ligações recebidas** (Calling API).
O que já foi validado e o que não foi está em [`STATUS.md`](STATUS.md). A implantação do servidor está em [`IMPLANTACAO.md`](IMPLANTACAO.md).

> **Aviso importante.** As regras, preços e a elegibilidade da Meta (principalmente da Calling API) mudam e variam por país. Este guia foi escrito sem acesso à documentação
> oficial da Meta (o site não estava acessível na ocasião), com base no que o OmniDesk já usa e em guias de terceiros. **Cada passo marcado com ⚠ deve ser conferido na
> documentação e na tela da própria Meta antes de contar com ele.** A integração do OmniDesk com a Meta só foi testada contra uma Meta simulada.

## Visão geral do que é preciso

| Peça | Quem fornece | Observação |
|---|---|---|
| Conta de negócios na Meta (Business Manager) | Você | Com a empresa **verificada** (CNPJ, documentos). Sem verificação há limites baixos. |
| App na Meta com o produto WhatsApp | Você | Em developers.facebook.com. |
| Número de telefone | Operadora de telefonia | Fixo ou móvel. **Não pode estar ativo no app WhatsApp comum nem no WhatsApp Business app**, a menos que você aceite migrá-lo. ⚠ |
| Forma de pagamento na conta da Meta | Você | Para cobrança das conversas por template (a Meta cobra por mensagem enviada de template; ver abaixo). |
| Servidor do OmniDesk com HTTPS público no webhook | Você | O webhook precisa ser público e com certificado válido. |

## Parte 1 — Preparar o número fixo

1. **Contrate o número** com a operadora e confirme que ele **recebe ligação de voz** (a Meta pode verificar o número por ligação, e um fixo não recebe SMS).
2. Decida o uso do número:
   - **Só WhatsApp:** o número fica dedicado ao WhatsApp Cloud API.
   - **WhatsApp + telefone (PABX):** possível, mas o número fica ligado a dois serviços. Para o desenvolvimento do PABX, prefira **um número para cada coisa**, ou um só se você tiver certeza de que a operadora entrega as ligações de voz normais ao Asterisk **e** a Meta aceita o número. ⚠
3. A ligação de verificação do código vai para esse número: deixe-o apontado para o seu Asterisk (e um ramal para atender) ou para um aparelho, para ouvir o código. ⚠

## Parte 2 — Conta e app na Meta

1. Em **business.facebook.com**, crie (ou use) a conta de negócios e **inicie a verificação da empresa**. Ela pode demorar dias; comece por aqui.
2. Em **developers.facebook.com → Meus apps → Criar app** (tipo *Empresa*), vinculado a essa conta de negócios. Adicione o produto **WhatsApp**.
3. Em **WhatsApp → Configuração da API**, adicione o seu número: informe o nome de exibição (a Meta analisa), escolha verificação por **ligação de voz** e digite o código.
4. Anote: **Phone number ID** e **WhatsApp Business Account ID (WABA ID)**.
5. Crie um **usuário do sistema** (Configurações do negócio → Usuários → Usuários do sistema), atribua o app e a conta do WhatsApp com permissões `whatsapp_business_management` e
   `whatsapp_business_messaging`, e gere um **token permanente**. Guarde-o no cofre de senhas. (O token "temporário" do painel vence em ~24 h e **não serve para produção**.)
6. No app, em **Configurações → Básico**, anote o **App Secret** (o OmniDesk usa para conferir a assinatura dos webhooks).
7. Cadastre uma **forma de pagamento** na conta do WhatsApp (Configurações do negócio → Pagamentos). ⚠

## Parte 3 — Ligar no OmniDesk

1. No painel, **Admin → Canais → Novo canal → WhatsApp**. Informe *Phone number ID*, *WABA ID*, o *token permanente* e o *App Secret*. Escolha o setor padrão e, se quiser, um fluxo publicado.
2. O canal mostra a **URL do webhook** e o **token de verificação**. Na Meta, em **WhatsApp → Configuração → Webhook**:
   - *URL de callback*: a URL mostrada (precisa ser pública, `https`, com a chave do canal no final).
   - *Token de verificação*: o mostrado no canal.
   - **Verificar e salvar**, e assine os campos **`messages`** e, para ligações, **`calls`**.
3. Para publicar o app (modo *Live*), a Meta pede uma **URL de política de privacidade**. Use a da empresa, ou preencha `PRIVACY_NAME` e `PRIVACY_CONTACT` no `.env`, recrie a API e use `https://SEU_DOMINIO/privacidade`.
4. **Teste de mensagem:** envie `hello_world` para um celular cadastrado como destinatário de teste e responda. A conversa deve aparecer em **Atendimentos**:
   ```
   docker compose exec api node dist/whatsapp-test.js 5511999998888
   ```
5. **Templates:** crie e aprove no Gerenciador do WhatsApp (a Meta analisa). O OmniDesk lista os aprovados, e só eles servem para iniciar conversa ou responder depois de 24 h.

Pronto quando: o celular de teste manda mensagem, ela cai na fila do setor, o atendente responde e a resposta chega.

## Parte 4 — Ligações recebidas pelo WhatsApp (Calling API)

⚠ **Esta parte nunca foi testada contra a Meta real.** O OmniDesk foi testado contra uma Meta simulada e com WebRTC de verdade num navegador de teste.

1. **Elegibilidade:** confirme na documentação e no WhatsApp Manager da Meta se o **seu número e o seu país** podem receber ligações pela API. Pode haver exigências de volume, verificação ou de tipo de número. ⚠
2. No **WhatsApp Manager → número → Calling**, ative as chamadas (o número precisa estar na Cloud API). Ou use **Admin → Canais → [canal] → Ligações pelo WhatsApp → Ligar**, que ativa pela API.
3. Assine o campo **`calls`** do webhook (mesma URL e mesma assinatura das mensagens).
4. **Para atender fora da rede local**, o navegador do atendente precisa de um servidor **TURN** (`VOIP_ICE_SERVERS` no `.env`). Sem TURN, a voz pode não passar por NAT/firewall.
5. O atendente precisa abrir o painel por **https** (microfone).
6. **Teste:** de um celular qualquer, ligue pelo WhatsApp para o número da empresa. O painel deve tocar para quem tem permissão; ao clicar em **Atender**, a voz deve fluir nos dois sentidos.
   Sem ninguém atender em ~28 s a ligação é recusada e fica registrada como perdida. Confira:
   - toca para o setor certo e o primeiro a atender fica com a ligação;
   - áudio nos dois sentidos, sem eco;
   - perdida/recusada e encerrada aparecem no histórico do atendimento.
7. Se algo falhar, os **nomes de endpoint e campo** da Calling API usados pelo OmniDesk (arquivo `apps/api/src/whatsapp/whatsapp-calls.service.ts` e `WhatsAppClient`) vieram de guias
   de terceiros: compare com a documentação oficial e ajuste.

Limites atuais: não grava a ligação, não faz ligação de saída pelo WhatsApp e a espera não passa pela fila de voz do PABX.

## Parte 5 — Custos e regras de uso (conferir na Meta) ⚠

- **Conversa iniciada pelo cliente:** dentro de 24 h da última mensagem dele você responde com texto livre; fora disso, só com **template aprovado**.
- **Mensagens de template** (campanhas, aviso fora da janela) têm **cobrança por mensagem**, que varia por país e categoria. Veja a tabela de preços atual da Meta e o impacto antes de disparar campanhas.
- **Campanhas em massa:** usam templates aprovados e respeitam opt-in. Disparo sem consentimento pode levar a bloqueio do número. Mantenha a lista de pessoas que pediram para sair.
- **Qualidade do número:** reclamações e bloqueios reduzem o limite diário e podem suspender o número.
- **LGPD:** informe no primeiro contato como os dados são tratados; o painel tem exportar e anonimizar.

## Checklist do canal oficial

- [ ] Empresa verificada na Meta e app em modo *Live*.
- [ ] Número aprovado, nome de exibição aprovado, verificado por voz.
- [ ] Token **permanente** do usuário do sistema no canal (não o temporário) e cópia no cofre.
- [ ] Webhook verificado, `messages` assinado; `calls` assinado se for usar ligações.
- [ ] Forma de pagamento cadastrada.
- [ ] Pelo menos um template aprovado para usar fora da janela de 24 h.
- [ ] Mensagem de ida e volta testada com um celular real.
- [ ] Ligação recebida testada com a Meta real (ou decisão de não usar ligações).
- [ ] TURN configurado se os atendentes ficam fora da rede do servidor.
- [ ] Política de privacidade publicada.

## Se algo falhar

| Sintoma | Causa provável |
|---|---|
| "Verificar e salvar" do webhook falha | URL não pública/sem https, token de verificação diferente, ou a API fora do ar |
| Mensagem do cliente não chega | campo `messages` não assinado, app em modo desenvolvimento só aceita números cadastrados, App Secret errado (assinatura recusada) |
| Resposta não sai | passou de 24 h sem template; token expirado; Phone number ID errado |
| Ligação não toca no painel | campo `calls` não assinado, chamadas não ativadas no número, número/país não elegível, atendente sem permissão |
| Ligação toca mas sem voz | falta TURN, painel sem https, microfone bloqueado no navegador |
