import { createHash, timingSafeEqual } from 'node:crypto';
import { In, type Repository } from 'typeorm';
import { decrypt } from '../common/crypto.js';
import { whatsappVariants } from '../common/phone.js';
import { sel } from '../common/types.js';
import { Channel, Contact } from '../entities/index.js';
import type { ChannelType } from '../entities/channel.entity.js';

/** Comparação em tempo constante (tokens de webhook, assinaturas). */
export function safeEqual(a: string, b: string) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** Canal com os segredos decifrados (nunca devolvidos pela API). */
export async function channelWithSecrets<T>(repo: Repository<Channel>, where: Partial<Pick<Channel, 'id' | 'publicKey' | 'type' | 'active'>>) {
  const channel = await repo.findOne({ where, select: sel<Channel>('id', 'tenantId', 'type', 'name', 'active', 'publicKey', 'settings', 'secrets') });
  if (!channel) return null;
  return { channel, secrets: (channel.secrets ? JSON.parse(decrypt(channel.secrets)) : {}) as T };
}

/** Contato do WhatsApp pelo número com DDI, com ou sem o nono dígito (o número exato tem preferência). */
export async function findWhatsAppContact(repo: Repository<Contact>, tenantId: string, phone: string): Promise<Contact | null> {
  const ids = whatsappVariants(phone);
  const found = await repo.findBy({ tenantId, channelType: 'whatsapp', externalId: In(ids) });
  return found.sort((a, b) => ids.indexOf(a.externalId) - ids.indexOf(b.externalId))[0] ?? null;
}

/** Acha ou cria o contato de um canal (pelo ID dele no canal). */
export async function upsertContact(repo: Repository<Contact>, channel: Channel, type: ChannelType, externalId: string, data: { name: string; phone?: string | null; email?: string | null }) {
  let contact = await repo.findOneBy({ tenantId: channel.tenantId, channelType: type, externalId });
  if (!contact) {
    try {
      contact = await repo.save(repo.create({
        tenantId: channel.tenantId, channelType: type, externalId: externalId.slice(0, 120), name: (data.name || externalId).slice(0, 120),
        phone: data.phone ?? null, email: data.email?.slice(0, 200) ?? null,
      }));
    } catch {
      // Duas mensagens ao mesmo tempo: a outra criou primeiro.
      contact = await repo.findOneByOrFail({ tenantId: channel.tenantId, channelType: type, externalId });
    }
  } else if (data.phone && !contact.phone) {
    await repo.update(contact.id, { phone: data.phone });
    contact.phone = data.phone;
  }
  return contact;
}

/** Tipo real de uma imagem pelos primeiros bytes (o canal às vezes informa errado). */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'image/gif';
  return null;
}
