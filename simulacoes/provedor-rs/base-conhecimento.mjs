// Base de conhecimento de um provedor de internet FICTÍCIO do Rio Grande do Sul ("Coxilha Fibra").
// Preços, regras e endereços são inventados para a simulação; não representam nenhuma empresa real.

export const EMPRESA = 'Coxilha Fibra';

export const ARTIGOS = [
  // ---------------- Comercial ----------------
  {
    title: 'Planos residenciais e preços',
    content: `Planos de internet 100% fibra óptica da Coxilha Fibra (preço mensal com pagamento em dia):
- Fibra 300 Mega: R$ 89,90 por mês. Roteador Wi-Fi 5 incluso em comodato.
- Fibra 600 Mega: R$ 109,90 por mês. Roteador Wi-Fi 6 incluso em comodato. É o plano mais vendido.
- Fibra 1 Giga: R$ 149,90 por mês. Roteador Wi-Fi 6 incluso e ponto extra de Wi-Fi (mesh) grátis.
Todos os planos têm download e upload simétricos (mesma velocidade para enviar e receber), franquia ilimitada e suporte 24 horas pelo chat.
Não há promoção de desconto em vigor. Preços para pessoa física; empresas têm planos próprios.`,
  },
  {
    title: 'Planos empresariais e IP fixo',
    content: `Para empresas (CNPJ) a Coxilha Fibra oferece:
- Empresarial 500 Mega com 1 IP fixo: R$ 219,90 por mês.
- Empresarial 1 Giga com 1 IP fixo: R$ 349,90 por mês.
- Link dedicado com SLA de 99,5% e atendimento prioritário: sob consulta com o Comercial.
IP fixo avulso para planos residenciais não é oferecido.`,
  },
  {
    title: 'Cidades atendidas e consulta de viabilidade',
    content: `A Coxilha Fibra atende no Rio Grande do Sul as cidades: Porto Alegre, Canoas, Esteio, Sapucaia do Sul, São Leopoldo, Novo Hamburgo, Caxias do Sul, Bento Gonçalves, Gramado e Canela.
Mesmo nessas cidades, nem todas as ruas têm fibra. Para confirmar, o Comercial faz a consulta de viabilidade pelo endereço completo com CEP e número.
Cidades fora da lista ainda não são atendidas.`,
  },
  {
    title: 'Como contratar, instalação e fidelidade',
    content: `Para contratar, o cliente fala com o Comercial e informa: nome completo, CPF, data de nascimento (maior de 18 anos), endereço com CEP e um telefone.
Instalação: gratuita com fidelidade de 12 meses. Sem fidelidade, a taxa de instalação é R$ 300,00.
Prazo de instalação: até 5 dias úteis após a aprovação do cadastro, com agendamento de turno (manhã ou tarde).
O roteador fica em comodato (empréstimo) e deve ser devolvido em caso de cancelamento.
Upgrade de plano é feito sem custo e sem nova fidelidade; a nova velocidade é liberada remotamente em até 2 horas.`,
  },
  {
    title: 'Cancelamento e multa de fidelidade',
    content: `O cliente pode pedir o cancelamento por qualquer canal, inclusive por este chat; um atendente registra o pedido e informa o protocolo.
Se o contrato tiver fidelidade em vigor, a multa é proporcional aos meses que faltam (o valor de R$ 300,00 da instalação dividido por 12, vezes os meses restantes).
O roteador em comodato deve ser devolvido em até 15 dias; a retirada é agendada pela equipe.
Mudança de endereço dentro da área atendida não exige cancelamento: custa R$ 100,00 e é agendada com o Comercial.`,
  },

  // ---------------- Financeiro ----------------
  {
    title: 'Segunda via de boleto e formas de pagamento',
    content: `Formas de pagamento: boleto bancário, PIX, débito automático e cartão de crédito recorrente.
A segunda via do boleto e o PIX copia e cola podem ser emitidos na hora pelo próprio chat, na opção "Segunda via de boleto / PIX", informando o CPF do titular.
Pagamentos por PIX são reconhecidos em até 1 hora. Boletos levam até 3 dias úteis para compensar.`,
  },
  {
    title: 'Datas de vencimento e troca de vencimento',
    content: `Datas de vencimento disponíveis: dias 5, 10, 15 e 20 de cada mês.
A troca da data de vencimento pode ser feita uma vez a cada 6 meses e é feita pelo setor Financeiro. Na primeira fatura após a troca é cobrado o valor proporcional (pro rata) dos dias.`,
  },
  {
    title: 'Atraso, redução de velocidade e bloqueio',
    content: `Fatura em atraso tem multa de 2% e juros de 1% ao mês, cobrados na fatura seguinte.
Com 15 dias de atraso, a velocidade é reduzida para 10% do plano. Com 30 dias de atraso, a conexão é bloqueada.
Depois do pagamento, a liberação é automática: até 1 hora para PIX e até 3 dias úteis para boleto. Enviar o comprovante para o Financeiro agiliza a liberação do boleto.`,
  },
  {
    title: 'Desbloqueio em confiança',
    content: `Clientes com a conexão bloqueada por atraso podem pedir o desbloqueio em confiança pelo próprio chat, na opção "Desbloqueio de conexão", informando o CPF do titular.
A conexão fica liberada por 3 dias, tempo para o cliente efetuar o pagamento. Pode ser usado uma vez a cada 30 dias.
Se o desbloqueio em confiança já foi usado no período, somente o Financeiro pode analisar o caso.`,
  },

  // ---------------- Suporte técnico ----------------
  {
    title: 'Internet lenta: o que verificar',
    content: `Quando a internet estiver lenta, siga estes passos:
1. Reinicie o roteador: desligue da tomada, aguarde 30 segundos e ligue de novo. Espere 3 minutos.
2. Faça o teste de velocidade com um computador ligado por cabo de rede no roteador. No Wi-Fi o resultado sempre é menor.
3. No Wi-Fi, prefira a rede 5G (nome terminado em _5G): é bem mais rápida, mas alcança menos distância e passa menos por paredes. A rede 2.4G alcança mais longe, porém é mais lenta (normalmente até 100 Mega).
4. Muitos aparelhos usando ao mesmo tempo (TVs em 4K, downloads, câmeras) dividem a velocidade.
5. Mantenha o roteador em local alto, central e longe de micro-ondas, espelhos e aquários.
Se pelo cabo a velocidade ficar abaixo de 80% do plano contratado, é preciso abrir um chamado com o Suporte Técnico.`,
  },
  {
    title: 'Wi-Fi não alcança todos os cômodos',
    content: `Wi-Fi fraco ou lento em alguns lugares da casa (quarto, fundos, andar de cima, garagem, pátio), mas bom perto do roteador:
paredes, lajes e distância enfraquecem o sinal. Opções:
- Usar a rede 2.4G nos cômodos mais distantes.
- Reposicionar o roteador em um ponto central da casa.
- Ponto extra de Wi-Fi (mesh): grátis no plano 1 Giga; para os outros planos custa R$ 15,00 por mês e é instalado pelo Suporte Técnico.
Repetidores comprados pelo cliente funcionam, mas a Coxilha Fibra não dá suporte a eles.`,
  },
  {
    title: 'Troca de senha ou nome da rede Wi-Fi',
    content: `A senha e o nome da rede Wi-Fi podem ser trocados pelo Suporte Técnico, por acesso remoto, após confirmar os dados do titular.
Por segurança, o assistente virtual nunca informa nem altera senhas pelo chat; peça para falar com um atendente.`,
  },
  {
    title: 'Luzes da ONU (aparelho da fibra)',
    content: `A ONU é o aparelho pequeno onde chega o cabo de fibra (cabo fino, geralmente amarelo ou branco, com conector verde ou azul). Significado das luzes:
- POWER (PWR) verde: aparelho ligado.
- PON verde fixa: fibra funcionando normalmente. PON piscando: o aparelho está tentando sincronizar; aguarde 5 minutos.
- LOS vermelha (acesa ou piscando): sem sinal de fibra. Não é problema de configuração e não se resolve reiniciando: o cabo de fibra pode estar rompido ou dobrado, dentro ou fora da casa. É preciso que a equipe de rede analise o sinal e, se necessário, agende uma visita técnica.
Nunca desconecte nem dobre o cabo de fibra, e não olhe diretamente para a ponta do conector.`,
  },
  {
    title: 'Sem internet: primeiros passos',
    content: `Se a internet parou de funcionar:
1. Veja se a ONU e o roteador estão ligados na tomada e com as luzes acesas.
2. Se a luz LOS da ONU estiver vermelha, há perda de sinal na fibra: é preciso encaminhar para a equipe de rede.
3. Se as luzes estiverem normais, reinicie a ONU e o roteador (30 segundos desligados) e aguarde 3 minutos.
4. Verifique se a fatura não está em atraso: com 30 dias de atraso a conexão é bloqueada (veja o desbloqueio em confiança).
5. Se continuar sem internet, um atendente faz o diagnóstico remoto.`,
  },
  {
    title: 'Visita técnica: prazo e custo',
    content: `Visitas técnicas são agendadas pelo Suporte Técnico ou pela equipe de rede, em até 48 horas.
A visita é gratuita quando o problema é na rede ou nos equipamentos da Coxilha Fibra. Se o problema for causado pelo cliente (cabo de fibra rompido dentro de casa, por exemplo por animal ou obra, ou equipamento do próprio cliente), a visita custa R$ 80,00.`,
  },

  // ---------------- NOC / rede ----------------
  {
    title: 'Quedas na região e manutenções programadas',
    content: `Quando há uma falha que afeta vários clientes (rompimento de cabo por temporal, acidente ou obra), a equipe de rede (NOC) registra um incidente massivo. Nesses casos não é preciso abrir chamado individual nem agendar visita: a equipe já está trabalhando e o atendimento informa a previsão de normalização.
O chat consulta automaticamente se existe ocorrência na cidade do cliente, na opção "Sem internet / queda na região".
Manutenções programadas acontecem de madrugada, entre 0h e 6h, com aviso de pelo menos 48 horas.
Em dias de temporal e ventos fortes, comuns no Rio Grande do Sul, rompimentos são mais frequentes e o prazo de reparo pode ser maior.`,
  },

  // ---------------- Geral ----------------
  {
    title: 'Horários de atendimento',
    content: `Suporte técnico pelo chat: 24 horas, todos os dias.
Comercial: segunda a sexta das 8h às 20h e sábado das 8h às 14h.
Financeiro: segunda a sexta das 8h às 18h.
Segunda via de boleto e desbloqueio em confiança funcionam 24 horas pelo próprio chat.`,
  },
];
