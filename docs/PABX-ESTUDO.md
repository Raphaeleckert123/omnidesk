# Estudo: recursos de PABX/call center para a escala do OmniDesk

Referência: centrais IP brasileiras com módulo de call center (a documentação pública da UC2B não foi encontrada; foram usados como parâmetro os manuais e datasheets abertos de centrais equivalentes, como uTech, Sincronismo e RDATASystem). O que é de fornecedor específico não entra aqui.

## O que o OmniDesk já tem
Fila por setor com prioridade e ordem de chegada, distribuição ao atendente livre há mais tempo, habilidade por setor (`voiceSkill`), pausa/pós-atendimento, transferência mantendo o lugar na fila, URA, gravação, ligação de saída, painel ao vivo (`/voice/board`), relatório com nível de serviço, abandono, espera, conversa, por dia/hora/setor/atendente, CSV.

## Plano e situação

### Bloco A. Filas independentes e transbordo
- [x] Fila como entidade própria: nome, estratégia (habilidade, mais ocioso, rodízio, menos chamadas, toque em todos), toque por atendente, pós-atendimento, limite em espera, aviso e espera por fila
- [x] Transbordo por tempo, fila cheia e sem atendente logado, para outra fila ou aviso gravado, com proteção contra laço; fora do horário
- [x] Anúncio da posição na fila e pedido de retorno sem perder o lugar
- [x] Atendente em várias filas, com nível diferente em cada uma
- [ ] Caixa postal, voltar para a URA como destino de transbordo e tempo estimado de espera

### Bloco B. Prioridade de atendente
- [x] Titular e reserva por fila (reserva entra conforme a espera), habilidade e escala por atendente
- [x] Prioridade por chamada: etiqueta do cliente, atendimento aberto, ligação repetida, espera acumulada
- [x] Volta para o atendente da última ligação do cliente, por alguns segundos
- [ ] Carteira fixa (atendente responsável pelo cliente)

### Bloco C. Métricas de telefonia
- [x] Nível de serviço por fila, TMA, TME, TMO, faixas de espera, pausas por motivo, ocupação e utilização, mapa hora × dia, reincidência
- [x] Nota ao fim da chamada, MOS/jitter/perda por chamada e tronco, ASR/NER, pico de chamadas, motivo de desligamento, DDD
- [x] CSV e relatório agendado por e-mail
- [ ] Exportação em PDF

### Bloco D. Painel ao vivo de call center (wallboard)
- [x] Tela cheia/TV, por fila e por atendente, alertas visuais e sonoros
- [x] Supervisor: ouvir, sussurrar, entrar, pausar ou tirar o atendente, mover e encerrar chamada

### Bloco E. Escala e confiabilidade
- [x] Teste de carga (`tests/voz-carga.mjs`), limites por linha, empresa e servidor, vários Asterisk
- [x] Linha reserva nas ligações de saída quando a operadora falha
- [x] Relatórios medidos com 1 milhão de ligações no ano: não precisam de tabelas agregadas nem particionamento por ora
- [ ] Alta disponibilidade do Kamailio (hoje é um só) e distribuição das chamadas de saída entre várias linhas
- [ ] Prazo de guarda para o histórico de ligações (as gravações já têm)

### Fora do plano original
- [x] Ramal em telefone IP de mesa ou ATA
- [x] Receber ligação com código de acesso (pausa URA e IA)

## Princípios
Tudo genérico (nada específico de cliente ou fornecedor), testado em CI com Asterisk simulado, e cada bloco entra no `main` só com a CI completa verde.
