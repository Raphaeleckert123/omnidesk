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
  /** Transcrição do áudio (mensagens de voz e gravações de ligações), cifrada. */
  @Column({ type: 'text', nullable: true, transformer: encryptedText }) transcript: string | null;
  /** pending = na fila; done = pronta; failed = erro (ver transcriptError). */
  @Column({ type: 'varchar', length: 10, nullable: true }) transcriptStatus: 'pending' | 'done' | 'failed' | null;
  @Column({ type: 'varchar', length: 200, nullable: true }) transcriptError: string | null;
  @Column({ type: 'timestamptz', nullable: true }) transcriptAt: Date | null;
  @Index() @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
