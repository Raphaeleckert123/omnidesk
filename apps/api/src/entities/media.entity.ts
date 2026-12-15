import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { encryptedText } from '../common/crypto.js';

/** Arquivo anexado a uma conversa (imagem, áudio, vídeo, documento). */
@Entity('media')
export class Media {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Index() @Column('uuid') tenantId: string;
  @Index() @Column('uuid') conversationId: string;
  @Column({ type: 'text', transformer: encryptedText }) fileName: string;
  @Column({ length: 100 }) mimeType: string;
  @Column({ type: 'int' }) size: number;
  @Column({ length: 300 }) storageKey: string;
  @Column({ length: 64 }) sha256: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
