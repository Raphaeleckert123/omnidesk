# Simulação: provedor de internet fictício do RS ("Coxilha Fibra")

Transforma a empresa demo do OmniDesk em um provedor de internet **fictício** e testa um atendimento por setor.
Empresa, clientes, CPFs, preços e sistema de gestão são inventados.

| Arquivo | O que é |
|---|---|
| `base-conhecimento.mjs` | 17 artigos: planos e preços, cidades atendidas, contratação, cancelamento, boletos, vencimentos, atraso e bloqueio, desbloqueio em confiança, internet lenta, Wi-Fi, luzes da ONU, sem internet, visita técnica, quedas na região, horários. |
| `erp-simulado.mjs` | "ERP" do provedor (porta 4020): fatura em aberto, desbloqueio em confiança (1 vez a cada 30 dias) e status da rede por cidade. |
| `setup.mjs` | Cria o setor NOC, a base, configura a IA e publica o fluxo: menu → autoatendimento de boleto/PIX, desbloqueio, verificação de queda na região, e assistente IA por setor (Suporte, NOC, Comercial, Financeiro). |
| `teste-setores.mjs` | Simula 8 clientes (um ou mais por setor) e gera um relatório com as conversas, decisões da IA, fontes, resumo e verificações. |

```bash
# API rodando com FLOW_HTTP_ALLOWED_HOSTS=localhost, banco com o seed aplicado
AI_PROVIDER=gemini AI_MODEL=gemini-2.5-flash AI_API_KEY=sua-chave node teste-setores.mjs relatorio.md
```

Outros provedores: `AI_PROVIDER=openai|anthropic|groq|...`; modelo local: `AI_PROVIDER=local AI_BASE_URL=http://localhost:11434/v1 AI_MODEL=llama3.1`
(com `AI_ALLOWED_PRIVATE_HOSTS=localhost` na API). Planos gratuitos limitam chamadas por minuto: o teste espera
`PAUSA_IA_MS` (padrão 7000) entre as mensagens para a IA.

## Resultado da simulação

`relatorio-simulacao.md` traz as 8 conversas completas, as decisões da IA, as fontes usadas, a classificação e o resumo,
com **23/23 verificações OK**. Nessa execução as respostas da IA foram escritas pelo Claude da sessão de desenvolvimento
por meio de `ponte-manual/` (uma API falsa compatível com a OpenAI que espera respostas em arquivos), porque não havia
chave de API disponível. Para repetir com um provedor de verdade, use as variáveis `AI_PROVIDER`, `AI_MODEL` e `AI_API_KEY`.

A simulação encontrou e ajudou a corrigir: mensagens fora de ordem quando cliente e robô escrevem na mesma transação,
números longos (código de barras) confundidos com CNPJ na máscara de privacidade, mensagens repetidas depois do
Assistente IA no fluxo e um artigo que a busca não encontrava por falta das palavras que os clientes usam.
