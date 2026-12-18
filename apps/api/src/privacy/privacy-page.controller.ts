import { Controller, Get, Header, NotFoundException } from '@nestjs/common';
import { Public } from '../common/decorators.js';
import { config } from '../config.js';

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Política de privacidade pública (a Meta exige uma URL para publicar o app). Sem nome e contato no .env, não existe. */
@Controller('public/privacidade')
export class PrivacyPageController {
  @Public()
  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  page() {
    const { name, contact } = config.privacyPage;
    if (!name || !contact) throw new NotFoundException();
    return privacyHtml(name, contact);
  }
}

export function privacyHtml(name: string, contact: string): string {
  const n = esc(name);
  const c = esc(contact);
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Política de Privacidade - ${n}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:42rem;margin:0 auto;padding:2rem 1rem;color:#1e293b}h1{font-size:1.6rem}h2{font-size:1.1rem;margin-top:1.8rem}</style>
</head><body>
<h1>Política de Privacidade</h1>
<p>Esta política explica como <strong>${n}</strong> trata os dados de quem entra em contato pelos canais de atendimento, como o WhatsApp. O atendimento usa o sistema OmniDesk e está em fase de testes.</p>
<h2>Dados que guardamos</h2>
<p>Nome do perfil, número de telefone, mensagens e arquivos enviados, além da data e da situação de cada atendimento.</p>
<h2>Para que usamos</h2>
<p>Para responder ao seu contato, manter o histórico do atendimento e testar o funcionamento do sistema. Não vendemos os seus dados.</p>
<h2>Com quem compartilhamos</h2>
<p>As mensagens do WhatsApp passam pela Meta, que opera o serviço. Se recursos de inteligência artificial estiverem ligados no atendimento, o provedor desse serviço também pode processar o texto das mensagens.</p>
<h2>Por quanto tempo</h2>
<p>Pelo tempo necessário ao atendimento e aos testes, ou até você pedir a exclusão. Cópias de segurança podem manter os dados por um período adicional limitado.</p>
<h2>Seus direitos e exclusão dos dados</h2>
<p>Você pode pedir acesso, correção ou exclusão dos seus dados, como prevê a Lei Geral de Proteção de Dados (Lei 13.709/2018). Escreva para <strong>${c}</strong> e informe o telefone usado no atendimento.</p>
</body></html>`;
}
