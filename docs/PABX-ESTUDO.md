# Estudo: recursos de PABX/call center para a escala do OmniDesk

Referência: centrais IP brasileiras com módulo de call center (a documentação pública da UC2B não foi encontrada; foram usados como parâmetro os manuais e datasheets abertos de centrais equivalentes, como uTech, Sincronismo e RDATASystem). O que é de fornecedor específico não entra aqui.

## O que o OmniDesk já tem
Fila por setor com prioridade e ordem de chegada, distribuição ao atendente livre há mais tempo, habilidade por setor (`voiceSkill`), pausa/pós-atendimento, transferência mantendo o lugar na fila, URA, gravação, ligação de saída, painel ao vivo (`/voice/board`), relatório com nível de serviço, abandono, espera, conversa, por dia/hora/setor/atendente, CSV.

## Lacunas e plano (ordem sugerida)

### Bloco A. Filas independentes e transbordo
- [ ] Fila como entidade própria (hoje é o setor): nome, estratégia (mais ocioso, round-robin, toque em todos, menor número de chamadas, por habilidade), tempo máximo de toque por atendente, tempo de pós-atendimento, limite de chamadas em espera, música/aviso de espera por fila
- [ ] Transbordo por timeout: após N segundos sem atendimento, a chamada vai para outra fila (ou URA, caixa postal, retorno, desligar com aviso), mantendo a posição por tempo de espera; cadeia de transbordo com proteção contra laço
- [ ] Transbordo por fila cheia, sem atendentes disponíveis/logados, e fora do horário
- [ ] Anúncio de posição e tempo estimado de espera; opção de pedir retorno em vez de esperar (callback)
- [ ] Atendente em várias filas com prioridade diferente em cada uma (penalidade)

### Bloco B. Prioridade de atendente
- [ ] Nível/peso por atendente e por fila (quem recebe primeiro), com regras: titular → reserva só quando a espera passa de X segundos
- [ ] Prioridade por chamada: cliente VIP/etiqueta, atendimento já aberto, retorno agendado, tempo de espera acumulado
- [ ] Atendente preferencial do cliente (carteira): tenta ele por X segundos antes de cair na fila geral
- [ ] Escalas e horários por atendente (entra/sai da fila sozinho)

### Bloco C. Métricas de telefonia
- [ ] Nível de serviço configurável por fila (X% em Y segundos), TMA, TME, TMO (tempo médio operacional), abandono por faixa de espera (0-10s, 10-30s, 30-60s…), tempo em pausa por motivo, ocupação e utilização por atendente, ligações por hora/dia da semana, 1ª chamada resolvida, reincidência (mesmo número em 24 h/7 dias), mapa de calor hora × dia
- [ ] Qualidade: nota CSAT/NPS ao fim da chamada, MOS/jitter/perda por chamada e por tronco, ASR/NER/CAPS dos troncos, motivo de desligamento
- [ ] Exportação PDF/CSV agendada por e-mail; relatórios por fila, atendente, tronco, ramal, DDD/operadora

### Bloco D. Painel ao vivo de call center (wallboard)
- [ ] Modo tela cheia/TV (sem menu), com atualização em tempo real
- [ ] Por fila: chamadas em espera, maior espera, atendentes livres/em chamada/em pausa/tocando, nível de serviço do dia, abandonadas, atendidas
- [ ] Alertas visuais e sonoros por limite (espera acima de X, nível de serviço abaixo de Y, fila sem atendente)
- [ ] Ações do supervisor: escutar, sussurrar e intervir (barge), forçar pausa/logoff, mover chamada de fila, derrubar chamada
- [ ] Tabela de atendentes com status, tempo no status e chamada atual

### Bloco E. Escala e confiabilidade
- [ ] Testes de carga (milhares de chamadas simultâneas simuladas), limites por empresa, múltiplos nós Asterisk com balanceamento (o estado já fica no Redis)
- [ ] Alta disponibilidade do Kamailio/Asterisk e failover de tronco
- [ ] Retenção/particionamento de `voice_calls` e rollups agregados por hora para relatórios rápidos

## Princípios
Tudo genérico (nada específico de cliente ou fornecedor), testado em CI com Asterisk simulado, e cada bloco entra no `main` só com a CI completa verde.
