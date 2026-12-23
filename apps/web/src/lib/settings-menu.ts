import type { ComponentType } from 'react';
import {
  IconBolt, IconBook, IconBuilding, IconClock, IconCode, IconDatabase, IconFlow, IconLock, IconPlug, IconReply, IconShield, IconSparkles, IconStar, IconSwitchboard, IconTag, IconUsers,
} from '@/components/icons';
import type { Role } from '@/lib/types';

export interface Access { role: Role; permissions?: string[] }

export interface SettingsItem {
  href: string;
  label: string;
  icon: ComponentType<{ size?: number }>;
  /** O que se resolve ali, em palavra de quem atende. */
  hint: string;
  /** Outras formas de procurar (aparecem só na busca). */
  words: string;
  roles?: Role[];
  /** Se definida, vale no lugar do perfil: o administrador pode liberar ou retirar por usuário. */
  perm?: string;
  /** Só para quem administra o servidor inteiro; cada tela tem a sua regra. */
  platform?: 'backups' | 'clients' | 'server';
}

export interface PlatformAccess { backups: boolean; clients: boolean; server: boolean }
export const NO_PLATFORM: PlatformAccess = { backups: false, clients: false, server: false };

export const SETTINGS_GROUPS: { title: string; items: SettingsItem[] }[] = [
  { title: 'Telefone e canais', items: [
    { href: '/admin/voice', label: 'Telefonia (PABX)', icon: IconSwitchboard, roles: ['admin'], hint: 'Linha da operadora, URA, áudios, filas, ramais, gravação e ligação para fora',
      words: 'ura menu audio dublado wav fila ramal operadora tronco sip gravar gravacao ligacao saida internacional espera transbordo interfone codigo discar numero' },
    { href: '/admin/channels', label: 'Canais', icon: IconPlug, roles: ['admin'], hint: 'Conectar WhatsApp, Telegram, Instagram, Messenger, e-mail e chat do site',
      words: 'whatsapp zap telegram instagram facebook messenger email chat site widget numero token webhook conectar' },
    { href: '/admin/business-hours', label: 'Horário de atendimento', icon: IconClock, roles: ['admin'], hint: 'Quando a empresa atende e o que acontece fora do horário',
      words: 'horario expediente feriado fechado fora aberto almoco fim de semana plantao' },
  ] },
  { title: 'Atendimento automático', items: [
    { href: '/admin/flows', label: 'Fluxos (chatbot/URA)', icon: IconFlow, roles: ['admin'], hint: 'O caminho de perguntas e opções antes do atendente',
      words: 'bot robo menu opcoes digite automatico chatbot ura caminho' },
    { href: '/admin/ai', label: 'Inteligência artificial', icon: IconSparkles, roles: ['admin'], hint: 'Assistente que responde sozinho, resumo e transcrição',
      words: 'ia assistente claude resumo transcricao responder sozinho chave' },
    { href: '/admin/knowledge', label: 'Base de conhecimento', icon: IconBook, roles: ['admin', 'supervisor'], hint: 'O que o assistente e a equipe consultam para responder',
      words: 'artigo duvida pergunta resposta manual ensinar ia' },
    { href: '/admin/automations', label: 'Automações', icon: IconBolt, perm: 'automation.manage', hint: 'Regras que agem sozinhas (encerrar, avisar, transferir)',
      words: 'regra inatividade encerrar sozinho alerta parado lembrete gatilho' },
    { href: '/admin/quick-replies', label: 'Respostas rápidas', icon: IconReply, roles: ['admin', 'supervisor'], hint: 'Textos prontos que o atendente insere com /',
      words: 'atalho texto pronto mensagem padrao modelo frase barra' },
  ] },
  { title: 'Equipe', items: [
    { href: '/admin/users', label: 'Usuários', icon: IconUsers, roles: ['admin'], hint: 'Criar e desativar pessoas, senha, permissões e limite de atendimentos',
      words: 'atendente funcionario senha permissao perfil supervisor administrador bloquear desativar login acesso 2fa' },
    { href: '/admin/departments', label: 'Setores', icon: IconBuilding, roles: ['admin'], hint: 'Quem atende o quê e como os atendimentos são divididos',
      words: 'departamento equipe time distribuicao fila suporte comercial financeiro membros' },
  ] },
  { title: 'Organização e qualidade', items: [
    { href: '/admin/tags', label: 'Etiquetas', icon: IconTag, perm: 'tags.manage', hint: 'Marcadores de clientes e de atendimentos', words: 'tag marcador categoria motivo vip classificar' },
    { href: '/admin/csat', label: 'Pesquisa de satisfação', icon: IconStar, roles: ['admin'], hint: 'A nota que o cliente dá no fim', words: 'nota avaliacao csat satisfacao estrela opiniao' },
  ] },
  { title: 'Segurança e sistema', items: [
    { href: '/admin/audit', label: 'Auditoria', icon: IconShield, perm: 'audit.view', hint: 'Quem fez o quê e quando', words: 'log historico registro quem mudou apagou seguranca bloqueado tentativa' },
    { href: '/admin/privacy', label: 'Privacidade (LGPD)', icon: IconLock, roles: ['admin'], hint: 'Prazo para apagar dados, exportar e anonimizar clientes', words: 'lgpd apagar dados retencao prazo anonimizar exportar excluir cliente' },
    { href: '/admin/integrations', label: 'Integrações (API)', icon: IconCode, roles: ['admin'], hint: 'Ligar outros sistemas (ERP, CRM) ao OmniDesk', words: 'api chave erp webhook sistema externo integrar token' },
    { href: '/admin/backups', label: 'Backups', icon: IconDatabase, roles: ['admin'], platform: 'backups', hint: 'Cópia de segurança e restauração', words: 'backup copia restaurar recuperar nuvem seguranca' },
    { href: '/admin/server', label: 'Servidor', icon: IconBolt, roles: ['admin'], platform: 'server', hint: 'Quanto o sistema está trabalhando e se já é hora de aumentar a máquina', words: 'motor motores processador cpu memoria lento lentidao desempenho capacidade escala escalabilidade limite' },
    { href: '/admin/clients', label: 'Empresas clientes', icon: IconBuilding, roles: ['admin'], platform: 'clients', hint: 'Criar, acompanhar o uso e suspender as empresas que você atende', words: 'plataforma cliente empresa revenda suspender reativar consumo cobranca mensalidade' },
  ] },
];

export const canSee = (user: Access, it: SettingsItem, platform: PlatformAccess) =>
  (it.perm ? !!user.permissions?.includes(it.perm) : !it.roles || it.roles.includes(user.role)) && (!it.platform || platform[it.platform]);

/** Sem acento e em minúsculas, para "horario" achar "Horário". */
export const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
